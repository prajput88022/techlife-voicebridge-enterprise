#!/usr/bin/env python3
"""
TechLife VoiceBridge Enterprise — Asterisk AGI Script
/usr/share/asterisk/agi-bin/techlife_agi.py
Multi-tenant: passes tenant_id to VoiceBridge API and webhook
"""
import sys, os, json, time, urllib.request, urllib.error

API_URL     = os.getenv('VOICEBRIDGE_API',     'http://127.0.0.1:4000')
WEBHOOK_URL = os.getenv('VOICEBRIDGE_WEBHOOK', 'http://127.0.0.1:5000')

def agi_read():    return sys.stdin.readline().strip()
def agi_cmd(cmd):
    sys.stdout.write(cmd + '\n'); sys.stdout.flush(); return agi_read()

def read_env():
    env = {}
    while True:
        line = agi_read()
        if not line: break
        if ':' in line:
            k, v = line.split(':', 1)
            env[k.strip()] = v.strip()
    return env

def post(url, data):
    try:
        body = json.dumps(data).encode()
        req  = urllib.request.Request(url, data=body,
               headers={'Content-Type':'application/json'}, method='POST')
        with urllib.request.urlopen(req, timeout=3) as r:
            return json.loads(r.read())
    except Exception as e:
        return {'error': str(e)}

def main():
    env    = read_env()
    args   = sys.argv[1:] if len(sys.argv) > 1 else ['inbound']
    mode   = args[0] if len(args) > 0 else 'inbound'
    exten  = args[1] if len(args) > 1 else 'unknown'
    caller = args[2] if len(args) > 2 else 'unknown'
    tenant = args[3] if len(args) > 3 else os.getenv('TECHLIFE_TENANT', '')

    call_uuid = env.get('agi_uniqueid', f'ast_{int(time.time())}')

    # Set 16kHz 16-bit mono
    agi_cmd('SET VARIABLE CHANNEL(audioreadformat) slin16')
    agi_cmd('SET VARIABLE CHANNEL(audiowriteformat) slin16')
    agi_cmd(f'VERBOSE "TechLife AGI mode={mode} tenant={tenant} call={call_uuid}" 1')

    if not tenant:
        agi_cmd('VERBOSE "TechLife: ERROR — no tenant_id set in pjsip.conf set_var" 1')
        return

    # Notify API
    resp = post(f'{API_URL}/api/tenant/{tenant}/calls/incoming', {
        'call_id': call_uuid, 'caller': caller,
        'exten': exten, 'pbx': 'asterisk', 'mode': mode,
    })

    # Notify webhook
    post(f'{WEBHOOK_URL}/webhook/{tenant}/asterisk/ari', {
        'type': 'StasisStart',
        'channel': {'id': call_uuid, 'caller': {'number': caller},
                    'dialplan': {'exten': exten}},
    })

    if mode == 'ai_agent':
        # Play beep then hold for EAGI audio streaming
        agi_cmd('EXEC Playback "beep"')
        agi_cmd(f'SET VARIABLE TECHLIFE_CALL_ID {call_uuid}')
        # In production with EAGI: read FD3 raw PCM → stream to ws://127.0.0.1:8765?tenant={tenant}&pbx=asterisk
        agi_cmd('WAIT FOR DIGIT 300000')
    else:
        # Route to best available agent
        agent_exten = resp.get('agent', {}).get('exten') if resp.get('agent') else None
        if agent_exten:
            agi_cmd(f'SET VARIABLE TECHLIFE_AGENT {agent_exten}')
            agi_cmd(f'EXEC Dial PJSIP/{agent_exten}')
        else:
            agi_cmd('EXEC Dial Local/9000@techlife-inbound')

    agi_cmd(f'VERBOSE "TechLife AGI done call={call_uuid}" 1')

if __name__ == '__main__':
    main()
