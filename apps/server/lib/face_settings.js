function envNum(name, fallback) {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function envBool(name, fallback) {
  const value = process.env[name]?.trim().toLowerCase();
  return value ? ['1', 'true', 'yes', 'y'].includes(value) : fallback;
}

module.exports = { envNum, envBool };
