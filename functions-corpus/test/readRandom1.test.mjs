// Share 1 of the thousand random queries (readRandom.cases.mjs).
import { done } from "./read.shared.mjs";
import { randomCases } from "./readRandom.cases.mjs";

await randomCases(1);
done();
