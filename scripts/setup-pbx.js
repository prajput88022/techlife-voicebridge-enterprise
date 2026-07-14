#!/usr/bin/env node
'use strict';
/**
 * TechLife VoiceBridge Enterprise — PBX Config Deployer
 * Copies and patches all PBX configs, deploys systemd service
 */
require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const CONFIGS = path.join(__dirname, '../configs');
const SI = process.env.SERVER_IP  || '127.0.0.1';
const SD = process.env.SIP_DOMAIN || '127.0.0.1';

function cp(src, dst) {
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    console.log(`  ✅ ${dst}`);
  } catch(e) { console.log(`  ❌ ${dst}: ${e.message}`); }
}

function patch(file) {
  try {
    let c = fs.readFileSync(file, 'utf8');
    c = c.replace(/SERVERIP/g, SI).replace(/SIPDOMAIN/g, SD);
    fs.writeFileSync(file, c);
  } catch {}
}

function exec(cmd) {
  try { execSync(cmd, { stdio: 'pipe' }); console.log(`  ✅ ${cmd}`); }
  catch(e) { console.log(`  ⚠️  ${cmd}: ${e.message?.slice(0,80)}`); }
}

console.log('\n🔧 TechLife VoiceBridge Enterprise — PBX Deploy\n');

// Asterisk
if (fs.existsSync('/etc/asterisk')) {
  console.log('Asterisk:');
  cp(`${CONFIGS}/asterisk/pjsip.conf`,       '/etc/asterisk/pjsip.conf');
  cp(`${CONFIGS}/asterisk/extensions.conf`,  '/etc/asterisk/extensions.conf');
  cp(`${CONFIGS}/asterisk/ari.conf`,         '/etc/asterisk/ari.conf');
  cp(`${CONFIGS}/asterisk/rtp.conf`,         '/etc/asterisk/rtp.conf');
  cp(`${CONFIGS}/asterisk/techlife_agi.py`,  '/usr/share/asterisk/agi-bin/techlife_agi.py');
  exec('chmod +x /usr/share/asterisk/agi-bin/techlife_agi.py');
  ['/etc/asterisk/pjsip.conf','/etc/asterisk/extensions.conf'].forEach(patch);
  exec('asterisk -rx "core reload"');
} else console.log('Asterisk: not installed (skipped)');

// FreeSWITCH
if (fs.existsSync('/etc/freeswitch')) {
  console.log('\nFreeSWITCH:');
  cp(`${CONFIGS}/freeswitch/00_techlife_dialplan.xml`, '/etc/freeswitch/dialplan/default/00_techlife.xml');
  cp(`${CONFIGS}/freeswitch/event_socket.conf.xml`,    '/etc/freeswitch/autoload_configs/event_socket.conf.xml');
  ['/etc/freeswitch/dialplan/default/00_techlife.xml'].forEach(patch);
  exec('fs_cli -p ClueCon -x "reloadxml"');
} else console.log('\nFreeSWITCH: not installed (skipped)');

// Kamailio
if (fs.existsSync('/etc/kamailio')) {
  console.log('\nKamailio:');
  cp(`${CONFIGS}/kamailio/kamailio.cfg`,     '/etc/kamailio/kamailio.cfg');
  cp(`${CONFIGS}/kamailio/dispatcher.list`,  '/etc/kamailio/dispatcher.list');
  patch('/etc/kamailio/kamailio.cfg');
  exec('systemctl restart kamailio');
} else console.log('\nKamailio: not installed (skipped)');

// Nginx
if (fs.existsSync('/etc/nginx')) {
  console.log('\nNginx:');
  cp(`${CONFIGS}/nginx/techlife.conf`, '/etc/nginx/sites-available/techlife');
  exec('ln -sf /etc/nginx/sites-available/techlife /etc/nginx/sites-enabled/techlife');
  exec('rm -f /etc/nginx/sites-enabled/default');
  exec('nginx -t && systemctl reload nginx');
}

// Systemd
console.log('\nSystemd:');
cp(`${CONFIGS}/systemd/techlife-voicebridge.service`, '/etc/systemd/system/techlife-voicebridge.service');
exec('systemctl daemon-reload && systemctl enable techlife-voicebridge');

console.log('\n✅ PBX config deploy complete.\n');
console.log('Next: systemctl start techlife-voicebridge');
