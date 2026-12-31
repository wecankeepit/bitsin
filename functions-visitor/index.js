/**
 * What works without an AI account: adding and deleting articles, and questions
 * about them on free AI (`reader`), and the prompt box at the foot of every page
 * (`wikiware`, shared with the sibling sites; what is this site's own is in
 * wikiware.settings.js).
 *
 * It is a functions codebase of its own on purpose. None of the owner's provider
 * keys is named here, so nothing asked here can reach one. It runs on free models
 * or on an AI account of whoever asks.
 *
 *   firebase deploy --only functions:visitor
 */
const { onRequest } = require("firebase-functions/v2/https");
require("firebase-admin").initializeApp();
const site = require("./wikiware/site");
const reader = require("./reader");

exports.wikiware = onRequest({ ...site.options, region: "us-central1" }, site.handler);
exports.reader = onRequest(reader.options, reader.handler);
