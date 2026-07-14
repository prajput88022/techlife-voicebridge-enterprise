#!/usr/bin/env bash
# ================================================================
#  TechLife VoiceBridge Enterprise v2.0 — One-Click Installer
#  Debian 12 (Bookworm) / Debian 13 (Trixie)
#  Multi-Tenant AI Call Center Platform
# ================================================================
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

RED='\033[0;31m';GRN='\033[0;32m';YLW='\033[1;33m'
BLU='\033[0;34m';CYN='\033[0;36m';BOLD='\033[1m';NC='\033[0m'

INSTALL_DIR="/opt/techlife-voicebridge"
LOG="/var/log/techlife-install.log"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

p()  { echo -e "${CYN}[INFO]${NC} $*" | tee -a "$LOG"; }
ok() { echo -e "${GRN}[ OK ]${NC} $*" | tee -a "$LOG"; }
w()  { echo -e "${YLW}[WARN]${NC} $*" | tee -a "$LOG"; }
e()  { echo -e "${RED}[ERR ]${NC} $*" | tee -a "$LOG"; exit 1; }
sec(){ echo -e "\n${BOLD}${BLU}━━━ $* ━━━${NC}" | tee -a "$LOG"; }

[[ $EUID -ne 0 ]] && e "Run as root: sudo bash install.sh"
source /etc/os-release 2>/dev/null || e "Cannot detect OS"
[[ "$ID" != "debian" ]] && e "Requires Debian (detected: $ID)"
OS_CODENAME="$VERSION_CODENAME"
p "OS: Debian $VERSION_ID ($OS_CODENAME)"

wizard() {
  echo -e "\n${BOLD}${CYN}════════════════════════════════════════${NC}"
  echo -e "${BOLD}${CYN}  TechLife VoiceBridge Enterprise Setup${NC}"
  echo -e "${BOLD}${CYN}════════════════════════════════════════${NC}\n"

  read -rp "CouchDB admin username [admin]: " COUCH_USER; COUCH_USER="${COUCH_USER:-admin}"
  while true; do read -rsp "CouchDB password: " COUCH_PASS; echo; read -rsp "Confirm: " C2; echo; [[ "$COUCH_PASS"=="$C2" ]] && break; w "Mismatch"; done
  read -rp "Super Admin email [superadmin@techlife.ai]: " SA_EMAIL; SA_EMAIL="${SA_EMAIL:-superadmin@techlife.ai}"
  read -rsp "Super Admin password [SuperAdmin@2024]: " SA_PASS; echo; SA_PASS="${SA_PASS:-SuperAdmin@2024}"
  read -rp "Anthropic API key (sk-ant-...): " ANTHROPIC_KEY; ANTHROPIC_KEY="${ANTHROPIC_KEY:-placeholder}"
  read -rp "DeepL API key (optional): " DEEPL_KEY; DEEPL_KEY="${DEEPL_KEY:-}"
  read -rp "Azure TTS key (optional): " AZURE_TTS_KEY; AZURE_TTS_KEY="${AZURE_TTS_KEY:-}"
  read -rp "Azure region [eastus]: " AZURE_REGION; AZURE_REGION="${AZURE_REGION:-eastus}"
  echo -e "\nPBX:\n  1) Asterisk\n  2) FreeSWITCH\n  3) Both\n  4) Full (+ Kamailio)"
  read -rp "Choice [1]: " PBX; PBX="${PBX:-1}"
  echo -e "\nWhisper:\n  1) tiny  2) base  3) medium  4) large-v3"
  read -rp "Choice [3]: " WC; WC="${WC:-3}"
  case "$WC" in 1) WM=tiny;; 2) WM=base;; 4) WM=large-v3;; *) WM=medium;; esac
  read -rp "Server IP [auto]: " SERVER_IP; [[ -z "$SERVER_IP" ]] && SERVER_IP=$(hostname -I|awk '{print $1}')
  read -rp "SIP domain [$SERVER_IP]: " SIP_DOMAIN; SIP_DOMAIN="${SIP_DOMAIN:-$SERVER_IP}"

  echo -e "\n${GRN}Config: CouchDB=$COUCH_USER | Whisper=$WM | PBX=$PBX | IP=$SERVER_IP${NC}"
  read -rp "Proceed? [y/N]: " GO; [[ "${GO,,}" != "y" ]] && echo "Aborted." && exit 0
}

install_base() {
  sec "System Packages"
  apt-get update -qq
  apt-get install -y --no-install-recommends \
    curl wget gnupg2 apt-transport-https ca-certificates lsb-release \
    software-properties-common build-essential git unzip \
    python3 python3-pip python3-venv python3-dev \
    libssl-dev libffi-dev portaudio19-dev ffmpeg espeak-ng \
    ufw nginx >> "$LOG" 2>&1
  if ! node -e "process.exit(parseInt(process.version.slice(1))<18?1:0)" 2>/dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >> "$LOG" 2>&1
    apt-get install -y nodejs >> "$LOG" 2>&1
  fi
  ok "Node $(node -v), Python $(python3 --version)"
}

install_couchdb() {
  sec "CouchDB"
  curl -fsSL https://couchdb.apache.org/repo/keys.asc \
    | gpg --dearmor | tee /usr/share/keyrings/couchdb-archive-keyring.gpg >/dev/null
  echo "deb [signed-by=/usr/share/keyrings/couchdb-archive-keyring.gpg] \
https://apache.jfrog.io/artifactory/couchdb-deb/ ${OS_CODENAME} main" \
    > /etc/apt/sources.list.d/couchdb.list
  apt-get update -qq
  echo "couchdb couchdb/mode select standalone"               | debconf-set-selections
  echo "couchdb couchdb/bindaddress string 127.0.0.1"         | debconf-set-selections
  echo "couchdb couchdb/adminpass password $COUCH_PASS"       | debconf-set-selections
  echo "couchdb couchdb/adminpass_again password $COUCH_PASS" | debconf-set-selections
  apt-get install -y couchdb >> "$LOG" 2>&1
  systemctl enable couchdb; systemctl start couchdb; sleep 4
  curl -sf "http://${COUCH_USER}:${COUCH_PASS}@127.0.0.1:5984/" | grep -q couchdb && ok "CouchDB running" || w "CouchDB check manually"
}

install_asterisk() {
  sec "Asterisk"
  apt-get install -y asterisk asterisk-dev >> "$LOG" 2>&1
  cp -f "$INSTALL_DIR/configs/asterisk/pjsip.conf"       /etc/asterisk/pjsip.conf
  cp -f "$INSTALL_DIR/configs/asterisk/extensions.conf"  /etc/asterisk/extensions.conf
  cp -f "$INSTALL_DIR/configs/asterisk/ari.conf"         /etc/asterisk/ari.conf
  cp -f "$INSTALL_DIR/configs/asterisk/rtp.conf"         /etc/asterisk/rtp.conf
  cp -f "$INSTALL_DIR/configs/asterisk/techlife_agi.py"  /usr/share/asterisk/agi-bin/
  chmod +x /usr/share/asterisk/agi-bin/techlife_agi.py
  sed -i "s/SERVERIP/$SERVER_IP/g;s/SIPDOMAIN/$SIP_DOMAIN/g" /etc/asterisk/pjsip.conf
  cat > /etc/asterisk/http.conf << 'EOF'
[general]
enabled=yes
bindaddr=127.0.0.1
bindport=8088
EOF
  systemctl enable asterisk; systemctl restart asterisk; ok "Asterisk done"
}

install_freeswitch() {
  sec "FreeSWITCH"
  wget -qO- https://freeswitch.signalwire.com/repo/deb/debian-release/signalwire-freeswitch-repo.gpg \
    | gpg --dearmor > /usr/share/keyrings/freeswitch-archive-keyring.gpg 2>/dev/null || true
  echo "deb [signed-by=/usr/share/keyrings/freeswitch-archive-keyring.gpg] \
https://freeswitch.signalwire.com/repo/deb/debian-release/ ${OS_CODENAME} main" \
    > /etc/apt/sources.list.d/freeswitch.list
  apt-get update -qq
  apt-get install -y freeswitch freeswitch-meta-all >> "$LOG" 2>&1 || { w "FS packages unavailable — install manually"; return; }
  cp -f "$INSTALL_DIR/configs/freeswitch/00_techlife_dialplan.xml" /etc/freeswitch/dialplan/default/00_techlife.xml
  cp -f "$INSTALL_DIR/configs/freeswitch/event_socket.conf.xml"    /etc/freeswitch/autoload_configs/event_socket.conf.xml
  sed -i "s/SERVERIP/$SERVER_IP/g;s/SIPDOMAIN/$SIP_DOMAIN/g" /etc/freeswitch/dialplan/default/00_techlife.xml
  systemctl enable freeswitch; systemctl restart freeswitch; ok "FreeSWITCH done"
}

install_kamailio() {
  sec "Kamailio"
  wget -qO- https://deb.kamailio.org/kamailiodebkey.gpg \
    | gpg --dearmor | tee /usr/share/keyrings/kamailio-archive-keyring.gpg >/dev/null
  echo "deb [signed-by=/usr/share/keyrings/kamailio-archive-keyring.gpg] \
https://deb.kamailio.org/kamailio58/ ${OS_CODENAME} main" \
    > /etc/apt/sources.list.d/kamailio.list
  apt-get update -qq
  apt-get install -y kamailio kamailio-websocket-modules kamailio-tls-modules >> "$LOG" 2>&1
  cp -f "$INSTALL_DIR/configs/kamailio/kamailio.cfg"    /etc/kamailio/kamailio.cfg
  cp -f "$INSTALL_DIR/configs/kamailio/dispatcher.list" /etc/kamailio/dispatcher.list
  sed -i "s/SERVERIP/$SERVER_IP/g;s/SIPDOMAIN/$SIP_DOMAIN/g" /etc/kamailio/kamailio.cfg
  systemctl enable kamailio; systemctl restart kamailio; ok "Kamailio done"
}

install_python() {
  sec "Python / Whisper ASR"
  python3 -m venv "$INSTALL_DIR/venv"
  source "$INSTALL_DIR/venv/bin/activate"
  pip install --upgrade pip wheel >> "$LOG" 2>&1
  pip install openai-whisper torch torchaudio \
    --extra-index-url https://download.pytorch.org/whl/cpu >> "$LOG" 2>&1
  pip install langdetect deepl python-dotenv >> "$LOG" 2>&1
  python3 -c "import whisper; whisper.load_model('$WM')" >> "$LOG" 2>&1 \
    && ok "Whisper $WM ready" || w "Whisper model will download on first run"
}

install_node() {
  sec "Node.js Application"
  cd "$INSTALL_DIR"
  npm install --production >> "$LOG" 2>&1
  ok "NPM packages installed"
}

setup_nginx() {
  cp -f "$INSTALL_DIR/configs/nginx/techlife.conf" /etc/nginx/sites-available/techlife
  ln -sf /etc/nginx/sites-available/techlife /etc/nginx/sites-enabled/techlife
  rm -f /etc/nginx/sites-enabled/default
  nginx -t >> "$LOG" 2>&1 && systemctl restart nginx; ok "Nginx configured"
}

setup_firewall() {
  ufw --force reset >> "$LOG" 2>&1
  ufw default deny incoming >> "$LOG" 2>&1
  ufw default allow outgoing >> "$LOG" 2>&1
  for r in "22/tcp" "80/tcp" "443/tcp" "5060/tcp" "5060/udp" "5061/tcp" "5080/tcp" "5080/udp"; do ufw allow $r >> "$LOG" 2>&1; done
  ufw allow 16384:32768/udp >> "$LOG" 2>&1
  ufw --force enable >> "$LOG" 2>&1; ok "Firewall configured"
}

write_env() {
  cat > "$INSTALL_DIR/.env" << EOF
SERVER_IP=${SERVER_IP}
SIP_DOMAIN=${SIP_DOMAIN}
API_PORT=4000
WS_PORT=8765
WEBHOOK_PORT=5000
DASHBOARD_PORT=3000
ESL_PORT=8776
LOG_DIR=/var/log/techlife
LOG_LEVEL=info
COUCH_URL=http://${COUCH_USER}:${COUCH_PASS}@127.0.0.1:5984
SUPERADMIN_EMAIL=${SA_EMAIL}
SUPERADMIN_PASS=${SA_PASS}
ANTHROPIC_API_KEY=${ANTHROPIC_KEY}
AI_MODEL=claude-sonnet-4-20250514
WHISPER_MODEL=${WM}
PYTHON_BIN=${INSTALL_DIR}/venv/bin/python3
DEEPL_API_KEY=${DEEPL_KEY}
AZURE_TTS_KEY=${AZURE_TTS_KEY}
AZURE_TTS_REGION=${AZURE_REGION}
JWT_SECRET=$(openssl rand -hex 32)
EOF
  chmod 600 "$INSTALL_DIR/.env"; ok ".env written"
}

install_service() {
  mkdir -p /var/log/techlife; chown www-data:www-data /var/log/techlife
  cp -f "$INSTALL_DIR/configs/systemd/techlife-voicebridge.service" /etc/systemd/system/
  sed -i "s|/opt/techlife-voicebridge|$INSTALL_DIR|g" /etc/systemd/system/techlife-voicebridge.service
  systemctl daemon-reload
  systemctl enable techlife-voicebridge
  systemctl start techlife-voicebridge; ok "Service started"
}

summary() {
  echo ""
  echo -e "${GRN}${BOLD}╔══════════════════════════════════════════════════════╗${NC}"
  echo -e "${GRN}${BOLD}║   TechLife VoiceBridge Enterprise — INSTALLED!       ║${NC}"
  echo -e "${GRN}${BOLD}╚══════════════════════════════════════════════════════╝${NC}"
  echo ""
  echo -e "  ${CYN}Dashboard${NC}     http://${SERVER_IP}"
  echo -e "  ${CYN}REST API${NC}      http://${SERVER_IP}:4000"
  echo -e "  ${CYN}Swagger${NC}       http://${SERVER_IP}:4000/api-docs"
  echo -e "  ${CYN}Webhooks${NC}      http://${SERVER_IP}:5000/webhook/test"
  echo -e "  ${CYN}CouchDB${NC}       http://127.0.0.1:5984/_utils/"
  echo ""
  echo -e "  ${YLW}Super Admin:${NC} ${SA_EMAIL} / ${SA_PASS}"
  echo -e "  ${YLW}SIP agents:${NC}  1001-1003  password: agent1234"
  echo -e "  ${YLW}AI line:${NC}     dial 9000"
  echo ""
  echo -e "  ${YLW}Logs:${NC}   journalctl -u techlife-voicebridge -f"
  echo -e "  ${YLW}Config:${NC} $INSTALL_DIR/.env"
  echo ""
}

# ════ MAIN ════
mkdir -p "$INSTALL_DIR"; touch "$LOG"
wizard
install_base
p "Copying application files to $INSTALL_DIR…"
cp -r "$SCRIPT_DIR/." "$INSTALL_DIR/"
write_env
install_couchdb
install_python
install_node
p "Setting up CouchDB databases…"
cd "$INSTALL_DIR" && node scripts/setup-db.js >> "$LOG" 2>&1 && ok "Databases ready"
setup_nginx
setup_firewall

case "$PBX" in
  1) install_asterisk ;;
  2) install_freeswitch ;;
  3) install_asterisk; install_freeswitch ;;
  4) install_asterisk; install_freeswitch; install_kamailio ;;
esac

install_service
summary
