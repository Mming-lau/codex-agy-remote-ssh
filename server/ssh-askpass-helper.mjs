const enabled = process.env.REMOTE_SSH_ASKPASS === "1";

async function answerPrompt() {
  const endpoint = process.env.REMOTE_SSH_ASKPASS_ENDPOINT;
  const token = process.env.REMOTE_SSH_ASKPASS_TOKEN;
  if (!endpoint || !token) process.exit(1);
  const prompt = process.argv.slice(2).join(" ") || "SSH authentication";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ prompt: prompt.slice(0, 1000) }),
  });
  if (!response.ok) process.exit(1);
  const payload = await response.json();
  if (typeof payload.value !== "string") process.exit(1);
  await new Promise((resolve) => {
    process.stdout.write(payload.value, (error) => {
      if (error) process.exitCode = 1;
      resolve();
    });
  });
  process.exit(process.exitCode || 0);
}

if (enabled) {
  try {
    await answerPrompt();
  } catch {
    process.stderr.write("SSH authentication input unavailable\n");
    process.exit(1);
  }
}
