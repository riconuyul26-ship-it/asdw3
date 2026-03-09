// ============================================================
// ecosystem.config.js
// PM2 configuration for running the bot on Ubuntu VPS.
// Usage: pm2 start ecosystem.config.js
// ============================================================

module.exports = {
  apps: [
    {
      name: "sui-arb-bot",
      script: "./dist/index.js",
      interpreter: "node",

      // --- Restart Behavior ---
      autorestart: true,
      max_restarts: 10,         // Restart up to 10 times before giving up
      min_uptime: "10s",        // Must run for 10s to count as a successful start
      restart_delay: 5000,      // Wait 5s between restarts

      // --- Resource Limits ---
      max_memory_restart: "512M",  // Restart if RAM exceeds 512MB

      // --- Logging ---
      error_file: "./logs/pm2-error.log",
      out_file: "./logs/pm2-out.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      merge_logs: true,

      // --- Environment ---
      env: {
        NODE_ENV: "production",
      },

      // --- Watch (disable in production) ---
      watch: false,
    },
  ],
};
