/**
 * bitsin Drive archive — files a copy of each directly-ingested PDF (e.g. from
 * onebrowser) into the PrinterFriendly folder.
 *
 * Deployed as a web app inside your own Google account, so files are owned
 * by you (bitsin's service account can only read Drive). bitsin's
 * processIngested task POSTs here after an article finishes processing.
 * Files are stamped "bitsin-ingested:<articleId>" in their description so
 * bitsin's 5-minute Drive sync skips them instead of ingesting a duplicate.
 *
 * Auth: a shared secret kept in Script Properties as ARCHIVE_SECRET (same
 * value as bitsin's Firebase secret BITSIN_ARCHIVE_SECRET). Never put it in
 * this file.
 */

var ARCHIVE_FOLDER_ID = "your-drive-folder-id";

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply_({ error: "bad json" });
  }
  var expected = PropertiesService.getScriptProperties().getProperty("ARCHIVE_SECRET");
  if (!expected || body.secret !== expected) {
    return reply_({ error: "unauthorized" });
  }
  if (!body.pdfBase64 || !body.filename || !body.articleId) {
    return reply_({ error: "pdfBase64, filename and articleId are required" });
  }

  var folder = DriveApp.getFolderById(ARCHIVE_FOLDER_ID);
  var marker = "bitsin-ingested:" + body.articleId;
  // Drive search can't query descriptions, so look up by name and check.
  var sameName = folder.getFilesByName(body.filename);
  while (sameName.hasNext()) {
    var prior = sameName.next();
    if (!prior.isTrashed() && (prior.getDescription() || "").indexOf(marker) === 0) {
      return reply_({ fileId: prior.getId(), url: prior.getUrl(), existed: true });
    }
  }

  var blob = Utilities.newBlob(
    Utilities.base64Decode(body.pdfBase64), "application/pdf", body.filename);
  var file = folder.createFile(blob);
  file.setDescription(marker + (body.sourceUrl ? " " + body.sourceUrl : ""));
  return reply_({ fileId: file.getId(), url: file.getUrl() });
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
