/**
 * The server part for everybody who isn't on the allowlist: their own library and
 * their questions about it (`reader`), and the prompt box at the foot of every page
 * (`wikiware`, shared with the sibling sites; what is this site's own is in
 * wikiware.settings.js).
 *
 * It is a functions codebase of its own on purpose. None of the owner's provider
 * keys is named here, so no request from a visitor can reach one. What a visitor
 * asks runs on free models or on an AI account of their own.
 *
 *   firebase deploy --only functions:visitor
 */
const { onRequest } = require("firebase-functions/v2/https");
require("firebase-admin").initializeApp();
const site = require("./wikiware/site");
const reader = require("./reader");

exports.wikiware = onRequest({ ...site.options, region: "us-central1" }, site.handler);
exports.reader = onRequest(reader.options, reader.handler);
