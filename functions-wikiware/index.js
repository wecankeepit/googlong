/**
 * The prompt box at the foot of the page, for every visitor: its one function. A codebase of its own, so that deploying it touches none of
 * the app's functions, and with no key of the app's: free models, or an account the visitor signs in to.
 * What is in wikiware/ is shared by several sites; never edit a copy. What is googlong's own is in wikiware.settings.js.
 */
const { onRequest } = require("firebase-functions/v2/https");
require("firebase-admin").initializeApp();
const site = require("./wikiware/site");

exports.wikiware = onRequest({ ...site.options, region: "us-central1" }, site.handler);
