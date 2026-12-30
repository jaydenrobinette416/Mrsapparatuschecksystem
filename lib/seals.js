const publishNtfy = require("./ntfy");

const SEAL_SLOTS = ["Seal 1", "Seal 2"];

function getSealEntries(responses) {
  const entries = [];

  for (const response of Array.isArray(responses) ? responses : []) {
    const row = response || {};
    const parts = String(row.value || "").split("|").map(part => part.trim());
    const types = String(row.type || "").toUpperCase().split(",").map(type => type.trim());

    for (const slot of SEAL_SLOTS) {
      if (!types.includes(slot.replace(" ", "").toUpperCase())) continue;

      const part = parts.find(value => value.startsWith(`${slot}:`));
      const sealNumber = part ? part.slice(slot.length + 1).trim() : "";
      // A blank field is not a new seal, so the last known number is kept.
      if (!sealNumber) continue;

      entries.push({
        section: String(row.section || "").trim(),
        shelf: String(row.shelf || row.subsection || "").trim(),
        item: String(row.item || "").trim(),
        slot,
        sealNumber
      });
    }
  }

  return entries;
}

async function trackSeals(db, submission) {
  const changes = [];

  for (const entry of getSealEntries(submission.responses)) {
    const key = JSON.stringify(
      [submission.base, submission.unit, entry.section, entry.shelf, entry.item, entry.slot]
        .map(value => value.toUpperCase())
    );
    const record = {
      ...entry,
      base: submission.base,
      unit: submission.unit,
      checkedBy: submission.checkedBy,
      checkDate: submission.checkDate,
      checkTime: submission.checkTime,
      createdAt: submission.createdAt
    };

    const previous = await db.collection("sealState").findOneAndUpdate(
      { _id: key },
      { $set: record },
      { upsert: true, returnDocument: "before" }
    );
    const previousSealNumber = previous ? previous.sealNumber : "";
    const changed = Boolean(previous) && previousSealNumber !== entry.sealNumber;

    await db.collection("sealHistory").insertOne({ ...record, previousSealNumber, changed });

    if (changed) changes.push({ ...entry, previousSealNumber });
  }

  if (!changes.length) return;

  const lines = changes.map(change => {
    const location = [change.section, change.shelf, change.item].filter(Boolean).join(" > ");
    return `${location} (${change.slot}): ${change.previousSealNumber} -> ${change.sealNumber}`;
  });

  await publishNtfy({
    base: submission.base,
    category: "MEDICAL",
    title: `${submission.unit} seal number changed`,
    message: `Base ${submission.base}, checked by ${submission.checkedBy || "unknown"} on ${submission.checkDate} at ${submission.checkTime}:\n\n${lines.join("\n")}`,
    priority: "high",
    tags: ["rotating_light"]
  });
}

module.exports = { trackSeals };
