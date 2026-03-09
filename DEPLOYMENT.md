# Sui Arbitrage Bot — Deployment Guide (Ubuntu VPS)

## Prerequisites
- Ubuntu 22.04 LTS (DigitalOcean Droplet, min 2GB RAM)
- A Sui wallet with SUI for gas fees (min 0.5 SUI recommended)
- DeepBook V3 Balance Manager object ID (created once, reusable)

---

## 1. Server Setup

```bash
# Update system
sudo apt update && sudo apt upgrade -y

# Install Node.js 20 via nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash
source ~/.bashrc
nvm install 20
nvm use 20
node --version   # Should show v20.x.x

# Install PM2 globally
npm install -g pm2

# Install Git
sudo apt install git -y
```

---

## 2. Deploy the Bot

```bash
# Create project directory
mkdir -p ~/bots && cd ~/bots

# Copy your project files (if using git)
git clone https://github.com/YOUR_USER/sui-arb-bot.git
cd sui-arb-bot

# OR upload files via scp from your local machine:
# scp -r ./sui-arb-bot ubuntu@YOUR_VPS_IP:~/bots/

# Install dependencies
npm install

# Build TypeScript
npm run build

# Verify dist/ folder was created
ls dist/
```

---

## 3. Configure Environment Variables (Secure Method)

**NEVER put your private key in the source code or commit .env to git.**

```bash
# Copy the example env file
cp .env.example .env

# Edit with nano (the file stays only on your server)
nano .env
```

Fill in ALL required values in `.env`:

```
PRIVATE_KEY=your_64_character_hex_private_key_here
DEEPBOOK_POOL_ID=0x4405b50d791fd3346754e8171aaab6bc2ed26c2c79f7b4f0aa6bbed8b63bfb6
DEEPBOOK_BALANCE_MANAGER_ID=0xYOUR_BALANCE_MANAGER_ID
CETUS_POOL_ID=0x2e041f3fd93646dcc877f783c1f2b7fa62d30271bdef1f21ef002cebf857bded
CETUS_GLOBAL_CONFIG_ID=0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f
MIN_PROFIT_USD=0.50
SLIPPAGE_BPS=50
FLASH_LOAN_AMOUNT_MIST=100000000000
SCAN_INTERVAL_MS=3000
MAX_GAS_BUDGET=50000000
```

```bash
# Restrict .env file permissions (only your user can read it)
chmod 600 .env

# Verify permissions
ls -la .env
# Should show: -rw------- 1 ubuntu ubuntu ...
```

---

## 4. Create DeepBook Balance Manager (One-Time Setup)

Before running the bot, you need a Balance Manager object on-chain.

```bash
# Run the setup script (one-time only)
node -e "
const { SuiClient } = require('@mysten/sui/client');
const { Ed25519Keypair } = require('@mysten/sui/keypairs/ed25519');
const { Transaction } = require('@mysten/sui/transactions');
require('dotenv').config();

async function createBalanceManager() {
  const client = new SuiClient({ url: process.env.SUI_RPC_URL });
  const keypair = Ed25519Keypair.fromSecretKey(Buffer.from(process.env.PRIVATE_KEY, 'hex'));
  const address = keypair.getPublicKey().toSuiAddress();

  const tx = new Transaction();
  tx.setSender(address);
  tx.setGasBudget(10000000);

  // Create balance manager
  tx.moveCall({
    target: '0x000000000000000000000000000000000000000000000000000000000000dee3::balance_manager::new',
    arguments: [],
  });

  const result = await client.signAndExecuteTransaction({
    signer: keypair,
    transaction: tx,
    options: { showObjectChanges: true },
  });

  console.log('Transaction:', result.digest);
  const created = result.objectChanges?.filter(c => c.type === 'created');
  console.log('Created objects:', JSON.stringify(created, null, 2));
  console.log('Copy the Balance Manager object ID to your .env file!');
}

createBalanceManager().catch(console.error);
"
```

Copy the returned object ID into `DEEPBOOK_BALANCE_MANAGER_ID` in your `.env`.

---

## 5. Start the Bot with PM2

```bash
# Start the bot
pm2 start ecosystem.config.js

# Verify it's running
pm2 status

# View live logs
pm2 logs sui-arb-bot

# View last 100 log lines
pm2 logs sui-arb-bot --lines 100
```

---

## 6. Enable PM2 Auto-Start on Server Reboot

```bash
# Generate startup script
pm2 startup

# Run the command it outputs (looks like):
# sudo env PATH=$PATH:/home/ubuntu/.nvm/versions/node/v20.x.x/bin pm2 startup systemd -u ubuntu --hp /home/ubuntu

# Save the current PM2 process list
pm2 save
```

---

## 7. Useful PM2 Commands

```bash
# Stop the bot
pm2 stop sui-arb-bot

# Restart the bot (e.g., after config change)
pm2 restart sui-arb-bot

# Reload without downtime (zero-downtime restart)
pm2 reload sui-arb-bot

# Delete from PM2 process list
pm2 delete sui-arb-bot

# Monitor CPU/RAM in real-time
pm2 monit

# View all logs
pm2 logs

# Flush log files
pm2 flush
```

---

## 8. Log Rotation Setup

```bash
# Install PM2 log rotation module
pm2 install pm2-logrotate

# Configure: rotate daily, keep 7 days, max 50MB per file
pm2 set pm2-logrotate:max_size 50M
pm2 set pm2-logrotate:retain 7
pm2 set pm2-logrotate:compress true
```

---

## 9. Security Hardening

```bash
# Set up UFW firewall (allow only SSH)
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow ssh
sudo ufw enable

# Disable root SSH login
sudo nano /etc/ssh/sshd_config
# Set: PermitRootLogin no
sudo systemctl restart sshd
```

---

## 10. Monitoring & Alerts (Optional)

```bash
# Install PM2+ (free tier available) for web dashboard
pm2 plus

# OR use simple cron to check bot health every 5 minutes
crontab -e
# Add: */5 * * * * pm2 status sui-arb-bot | grep -q "online" || pm2 restart sui-arb-bot
```

---

## 11. Tuning Parameters

| Parameter | Default | Notes |
|-----------|---------|-------|
| `FLASH_LOAN_AMOUNT_MIST` | 100B (100 SUI) | Higher = more potential profit, higher slippage |
| `MIN_PROFIT_USD` | $0.50 | Lower threshold = more trades but more risk |
| `SLIPPAGE_BPS` | 50 (0.5%) | Lower = safer but more failed txns |
| `SCAN_INTERVAL_MS` | 3000ms | Lower = faster but more RPC calls |
| `MAX_GAS_BUDGET` | 50M MIST | Never paid if tx reverts profitably |

---

## 12. Common Issues

**"Missing required environment variable"**
→ Check your `.env` file is complete and has no extra spaces.

**"Low SUI balance for gas"**
→ Top up your wallet with at least 0.5 SUI.

**Transactions keep reverting**
→ Increase `SLIPPAGE_BPS` or decrease `FLASH_LOAN_AMOUNT_MIST`.

**"Rate limit" errors from RPC**
→ Increase `SCAN_INTERVAL_MS` or upgrade to a paid RPC provider (Triton, Shinami, Blockeden).

**No opportunities found**
→ Normal during low-volatility periods. The bot is working correctly.

---

## Important Disclaimer

This bot is for educational purposes. DeFi arbitrage involves real financial risk.
Test thoroughly on Sui testnet before deploying with real funds.
Monitor the bot closely during initial operation.
