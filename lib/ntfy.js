module.exports = async function publishNtfy({ base, category, title, message, priority, tags }) {
  // e.g. NTFY_TOPIC_93_VEHICLE; NTFY_TOPIC is the fallback for anything not set.
  const topicName = `NTFY_TOPIC_${String(base || "").trim()}_${String(category || "").trim()}`.toUpperCase();
  const topic = String(process.env[topicName] || process.env.NTFY_TOPIC || "").trim();
  if (!topic) {
    throw new Error(`Missing ${topicName} or NTFY_TOPIC environment variable`);
  }

  const server = String(process.env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
  const serverUrl = new URL(server);
  if (serverUrl.protocol !== "https:" && serverUrl.protocol !== "http:") {
    throw new Error("NTFY_SERVER must use HTTP or HTTPS");
  }

  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    Title: String(title || "Apparatus Check"),
    Priority: String(priority || "default")
  };
  if (Array.isArray(tags) && tags.length) {
    headers.Tags = tags.join(",");
  }

  const token = String(process.env.NTFY_TOKEN || "").trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(
      `${server.replace(/\/+$/, "")}/${encodeURIComponent(topic)}`,
      {
        method: "POST",
        headers,
        body: String(message || ""),
        signal: controller.signal
      }
    );
    if (!response.ok) {
      throw new Error(`ntfy request failed with status ${response.status}`);
    }
  } finally {
    clearTimeout(timeout);
  }
};
