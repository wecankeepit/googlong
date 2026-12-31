import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const at = process.argv.indexOf("--project");
if (at < 0) throw new Error("name the project: --project <id>");
const app = initializeApp({ projectId: process.argv[at + 1] });
const from = getFirestore(app);
const to = getFirestore(app, "visitors");
const items = (db) => db.collection("cse").doc("sets").collection("items");
const [index, sets] = await Promise.all([from.collection("cse").doc("index").get(), items(from).get()]);
if (!index.exists || sets.empty) throw new Error("no lists found; nothing was written");
for (const d of sets.docs) await items(to).doc(d.id).set(d.data());
await to.collection("cse").doc("index").set(index.data());
const back = await items(to).get();
console.log(`${back.size} of ${sets.size} lists are in the visitors' database`);
