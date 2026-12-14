// multiple-gmail scheduled send, Google side.
//
// multiple-gmail schedules an email in a "gmail" mode account by saving it as a Gmail draft with the header
// X-MG-Send-At (UTC time). This script runs inside that mailbox every minute, and when the time has come it removes
// the header and sends the draft, so the email goes out even when the computer is off. Drafts without the header are
// never touched.
//
// Setup (once per Gmail account, signed in as that account):
//   1. script.google.com > New project, name it "multiple-gmail scheduled send", paste this file over Code.gs.
//   2. Services (+) > Gmail API > Add (the identifier must stay "Gmail").
//   3. Run installTrigger and approve the permissions. Run selfTest to see the scheduled drafts it finds.
//
// Sent emails get the label "Planlı/Gönderildi". If sending fails, the draft keeps its time, gets "Planlı/Hata", and
// is not retried until it is changed (for example rescheduled from multiple-gmail).

var MG_SENT_LABEL = 'Planlı/Gönderildi';
var MG_FAILED_LABEL = 'Planlı/Hata';
var MG_MAX_DRAFTS = 500;
var MG_CACHE_SECONDS = 21600;
var MG_HEADER_RE = /^x-mg-send-at:[ \t]*(.*)$/i;

// ---------- MIME helpers (strings hold one byte per character) ----------

function mgSplit(mime) {
  var crlf = mime.indexOf('\r\n\r\n');
  var lf = mime.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { head: mime.slice(0, crlf + 2), rest: mime.slice(crlf + 2) };
  if (lf >= 0) return { head: mime.slice(0, lf + 1), rest: mime.slice(lf + 1) };
  return { head: mime, rest: '' };
}

function mgHeaderLines(head) {
  var parts = head.match(/[^\n]*\n|[^\n]+$/g) || [];
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    if (/^[ \t]/.test(parts[i]) && out.length) out[out.length - 1] += parts[i];
    else out.push(parts[i]);
  }
  return out;
}

function mgReadSendAt(mime) {
  var lines = mgHeaderLines(mgSplit(mime).head);
  for (var i = 0; i < lines.length; i++) {
    var m = MG_HEADER_RE.exec(lines[i].replace(/\r?\n[ \t]*/g, ' ').replace(/\s+$/, ''));
    if (m) return m[1].trim();
  }
  return null;
}

function mgStripSendAt(mime) {
  var s = mgSplit(mime);
  var kept = mgHeaderLines(s.head).filter(function (l) {
    return !MG_HEADER_RE.test(l.split(/\r?\n/)[0]);
  });
  return kept.join('') + s.rest;
}

function mgIsDue(iso, nowMs) {
  var t = Date.parse(iso);
  return !isNaN(t) && t <= nowMs;
}

function mgRawToString(raw) {
  var bytes = typeof raw === 'string' ? Utilities.base64DecodeWebSafe(raw) : raw;
  return Utilities.newBlob(bytes).getDataAsString('ISO-8859-1');
}

function mgEncode(str) {
  var bytes = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i) & 255;
    bytes.push(c > 127 ? c - 256 : c);
  }
  return Utilities.base64EncodeWebSafe(bytes);
}

function mgHeaderValue(headers) {
  for (var i = 0; i < (headers || []).length; i++) {
    if (MG_HEADER_RE.test(headers[i].name + ':')) return String(headers[i].value || '').trim();
  }
  return '';
}

// ---------- Gmail ----------

var mgLabelCache = {};

function mgLabelId(name) {
  if (mgLabelCache[name]) return mgLabelCache[name];
  var labels = Gmail.Users.Labels.list('me').labels || [];
  for (var i = 0; i < labels.length; i++) {
    if (labels[i].name === name) return (mgLabelCache[name] = labels[i].id);
  }
  var created = Gmail.Users.Labels.create(
    { name: name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
    'me'
  );
  return (mgLabelCache[name] = created.id);
}

function mgListDrafts() {
  var out = [];
  var pageToken;
  do {
    var opts = { maxResults: 100 };
    if (pageToken) opts.pageToken = pageToken;
    var page = Gmail.Users.Drafts.list('me', opts);
    var drafts = page.drafts || [];
    for (var i = 0; i < drafts.length && out.length < MG_MAX_DRAFTS; i++) out.push(drafts[i]);
    pageToken = page.nextPageToken;
  } while (pageToken && out.length < MG_MAX_DRAFTS);
  return out;
}

// The draft's send time ('' when none), cached per draft message: a changed draft gets a new message id.
function mgSendAtOf(cache, draft) {
  var key = 'mg:' + draft.id + ':' + (draft.message && draft.message.id);
  var cached = cache.get(key);
  if (cached !== null) return cached;
  var full = Gmail.Users.Drafts.get('me', draft.id, { format: 'metadata' });
  var value = mgHeaderValue(full.message && full.message.payload && full.message.payload.headers);
  cache.put(key, value, MG_CACHE_SECONDS);
  return value;
}

// Sends one due draft. Returns the draft message id to remember as failed, or null.
function mgSendOne(id) {
  var d = Gmail.Users.Drafts.get('me', id, { format: 'raw' });
  var original = mgRawToString(d.message.raw);
  var threadId = d.message.threadId;
  if (mgReadSendAt(original) === null) return null;
  var stripped = false;
  try {
    Gmail.Users.Drafts.update(
      { id: id, message: { raw: mgEncode(mgStripSendAt(original)), threadId: threadId } },
      'me',
      id
    );
    stripped = true;
    var sent = Gmail.Users.Drafts.send({ id: id }, 'me');
    try {
      Gmail.Users.Messages.modify({ addLabelIds: [mgLabelId(MG_SENT_LABEL)] }, 'me', sent.id);
    } catch (e) {
      console.error('multiple-gmail: sent draft ' + id + ' but could not label it: ' + e);
    }
    return null;
  } catch (err) {
    console.error('multiple-gmail: could not send draft ' + id + ': ' + err);
    var msgId = d.message.id;
    if (stripped) {
      try {
        var restored = Gmail.Users.Drafts.update({ id: id, message: { raw: mgEncode(original), threadId: threadId } }, 'me', id);
        msgId = restored.message.id;
      } catch (e2) {
        console.error('multiple-gmail: could not restore the send time on draft ' + id + ': ' + e2);
      }
    }
    try {
      Gmail.Users.Messages.modify({ addLabelIds: [mgLabelId(MG_FAILED_LABEL)] }, 'me', msgId);
    } catch (e3) {
      console.error('multiple-gmail: could not label failed draft ' + id + ': ' + e3);
    }
    return msgId;
  }
}

function mgRun() {
  var cache = CacheService.getScriptCache();
  var props = PropertiesService.getScriptProperties();
  var failed = JSON.parse(props.getProperty('mg_failed') || '{}');
  var stillFailed = {};
  var now = Date.now();
  var drafts = mgListDrafts();
  for (var i = 0; i < drafts.length; i++) {
    var d = drafts[i];
    var msgId = d.message && d.message.id;
    if (failed[d.id] && failed[d.id] === msgId) {
      stillFailed[d.id] = msgId;
      continue;
    }
    var sendAt = mgSendAtOf(cache, d);
    if (!sendAt || !mgIsDue(sendAt, now)) continue;
    var failedMsg = mgSendOne(d.id);
    if (failedMsg) stillFailed[d.id] = failedMsg;
  }
  props.setProperty('mg_failed', JSON.stringify(stillFailed));
}

// ---------- entry points ----------

function tick() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return;
  try {
    mgRun();
  } finally {
    lock.releaseLock();
  }
}

function installTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'tick') ScriptApp.deleteTrigger(triggers[i]);
  }
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(1).create();
  mgLabelId(MG_SENT_LABEL);
  mgLabelId(MG_FAILED_LABEL);
  console.log('multiple-gmail: trigger installed, runs every minute.');
}

function selfTest() {
  var cache = CacheService.getScriptCache();
  var drafts = mgListDrafts();
  var found = 0;
  for (var i = 0; i < drafts.length; i++) {
    var sendAt = mgSendAtOf(cache, drafts[i]);
    if (sendAt) {
      found++;
      console.log('scheduled draft ' + drafts[i].id + ' at ' + sendAt);
    }
  }
  console.log('multiple-gmail: ' + drafts.length + ' drafts checked, ' + found + ' scheduled.');
}
