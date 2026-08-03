# Multi-Tenant Configuration & Role-Based Access Control (RBAC)

## Overview

TechLife VoiceBridge Enterprise now supports **fully tenant-isolated configurations** with **hierarchical role-based access control**. All vendor preferences, API keys, and settings are stored per-tenant in the database (NOT in .env).

### Key Features

✅ **Per-Tenant Vendor Control** — Each tenant independently chooses LLM, TTS, ASR, Translation, and Call vendors
✅ **Natural Voice Support** — Premium TTS voices with cost markup tracking
✅ **Role Hierarchy** — SuperAdmin > TenantAdmin > Manager > User > Agent
✅ **Permission-Based Access** — Granular control over who can do what
✅ **API Key Management** — Secure per-tenant credential storage
✅ **Audit Logging** — Track all configuration changes
✅ **Caching Layer** — 5-minute cache for config with automatic invalidation

---

## Role Hierarchy

### 1. **SuperAdmin** (Global)
Manages the entire platform across all tenants.

**Permissions:**
- Create/read/update/suspend tenants
- Manage tenant admins
- Access all reports
- View platform-wide stats
- Override any tenant configuration

**API Access:** `/api/superadmin/*`

```bash
# List all tenants
GET /api/superadmin/tenants

# Create tenant
POST /api/superadmin/tenants
{
  "name": "Acme Corp",
  "email": "admin@acme.com",
  "plan": "premium"
}

# View platform stats
GET /api/superadmin/stats
```

---

### 2. **Tenant Admin**
Full control over their tenant's configuration, users, and operations.

**Permissions:**
- Read/update tenant config
- **Manage vendor preferences (LLM, TTS, ASR, etc.)**
- Create/update/delete users within tenant
- Assign roles to users (cannot create SuperAdmin)
- Access all tenant reports
- Manage billing and pricing

**API Access:** `/api/tenant/:tenantId/*`

```bash
# Get tenant config
GET /api/tenant/acme/config

# Update LLM vendor preference
PUT /api/tenant/acme/config/vendors/llm
{
  "preferred": "gpt4o",
  "fallback": "claude_sonnet",
  "options": {
    "gpt4o": {
      "enabled": true,
      "api_key": "sk-..."
    },
    "claude_sonnet": {
      "enabled": false,
      "api_key": ""
    }
  }
}

# Test vendor connection
POST /api/tenant/acme/config/vendors/tts/test

# Create user
POST /api/tenant/acme/users
{
  "name": "John Doe",
  "email": "john@acme.com",
  "password": "SecurePass123!",
  "role": "tenant_manager"
}
```

---

### 3. **Tenant Manager**
Manages day-to-day operations but cannot modify vendor settings or billing.

**Permissions:**
- Read tenant config (view-only)
- List/create/update users (cannot change roles)
- Access reports
- Manage queues and call routing
- View call history and transcripts

**Cannot:**
- Modify vendor preferences
- Change user roles
- Access billing
- Delete users

```bash
# Read tenant config
GET /api/tenant/acme/config

# List users
GET /api/tenant/acme/users

# Cannot update config (403 Forbidden)
PUT /api/tenant/acme/config/vendors/llm  ❌ Forbidden
```

---

### 4. **Tenant User**
Basic access to view information and handle limited operations.

**Permissions:**
- View own profile
- View calls and transcripts
- Access reports

**Cannot:**
- Create/modify users
- Change settings
- Manage vendors

---

### 5. **Agent**
Call center agents who handle incoming calls.

**Permissions:**
- Make/receive calls
- View own call history
- Update own status (online/offline)

**Cannot:**
- Access configuration
- View other users' calls
- Manage any settings

---

## Tenant Configuration Structure

Each tenant has a `main_config` document stored in their database:

```javascript
{
  "_id": "main_config",
  "tenant_id": "acme",
  
  // LLM Configuration
  "vendors": {
    "llm": {
      "preferred": "gpt4o",
      "fallback": "claude_sonnet",
      "options": {
        "gpt4o": {
          "enabled": true,
          "api_key": "sk-..."
        },
        "gpt4o_mini": {
          "enabled": true,
          "api_key": "sk-..."
        },
        "claude_sonnet": {
          "enabled": false,
          "api_key": ""
        }
      }
    },
    
    // TTS Configuration with Natural Voices
    "tts": {
      "preferred": "azure",
      "fallback": "espeak",
      "options": {
        "azure": {
          "enabled": true,
          "api_key": "...",
          "region": "eastus"
        },
        "elevenlabs": {
          "enabled": false,
          "api_key": "",
          "voice_id": ""
        }
      },
      "natural_voice": {
        "enabled": true,
        "premium_cost_multiplier": 1.5,  // 50% markup
        "preferred_voices": {
          "en": "en-US-JennyNeural",
          "es": "es-ES-ElviraNeural",
          "hi": "hi-IN-SwaraNeural",
          "fr": "fr-FR-DeniseNeural"
        }
      }
    },
    
    // ASR Configuration
    "asr": {
      "preferred": "deepgram",
      "fallback": "whisper",
      "options": {
        "deepgram": {
          "enabled": true,
          "api_key": "...",
          "model": "nova"
        },
        "whisper": {
          "enabled": true
        }
      }
    },
    
    // Translation Configuration
    "translation": {
      "preferred": "deepl",
      "fallback": "libretranslate",
      "options": {
        "deepl": {
          "enabled": true,
          "api_key": "..."
        }
      }
    },
    
    // Call Vendor (Twilio, Vonage, etc.)
    "call_vendor": {
      "preferred": "twilio",
      "options": {
        "twilio": {
          "enabled": true,
          "account_sid": "...",
          "auth_token": "...",
          "phone_number": "+1234567890"
        }
      }
    },
    
    // PBX Configuration
    "pbx": {
      "preferred": "asterisk",
      "options": {
        "asterisk": {
          "enabled": true,
          "host": "192.168.1.100",
          "port": 5060,
          "username": "admin",
          "password": "***"
        }
      }
    }
  },
  
  "pricing": {
    "plan": "premium",
    "concurrent_call_limit": 100,
    "max_recording_hours_per_month": 1000
  },
  
  "performance": {
    "max_history_messages": 10,
    "asr_timeout_ms": 5000,
    "llm_timeout_ms": 15000,
    "tts_timeout_ms": 10000
  },
  
  "features": {
    "recording": true,
    "transcription": true,
    "translation": true,
    "sentiment_analysis": false,
    "crm_integration": false
  },
  
  "updated_at": "2024-08-03T12:00:00Z",
  "updated_by": "admin@acme.com"
}
```

---

## API Endpoints

### Configuration Management

#### Get Tenant Configuration
```bash
GET /api/tenant/:tenantId/config
Authorization: Bearer <token>

Response:
{
  "config": { /* full config object */ },
  "cached": true  # Whether result came from cache
}
```

#### Update Entire Configuration
```bash
PUT /api/tenant/:tenantId/config
Authorization: Bearer <token>
Content-Type: application/json

Body:
{
  "vendors": { /* partial or full updates */ },
  "pricing": { /* updates */ },
  "features": { /* updates */ }
}
```

#### Update Specific Vendor
```bash
PUT /api/tenant/:tenantId/config/vendors/:vendor
# vendor = llm | tts | asr | translation | pbx | call_vendor

Body:
{
  "preferred": "gpt4o",
  "fallback": "claude_sonnet",
  "options": {
    "gpt4o": {
      "enabled": true,
      "api_key": "sk-..."
    }
  }
}
```

#### Get Vendor Status
```bash
GET /api/tenant/:tenantId/config/vendors/:vendor/status

Response:
{
  "vendor": "llm",
  "preferred": "gpt4o",
  "enabled_options": ["gpt4o", "gpt4o_mini", "claude_sonnet"],
  "all_options": ["gpt4o", "gpt4o_mini", "claude_sonnet", "deepseek"]
}
```

#### Test Vendor Connection
```bash
POST /api/tenant/:tenantId/config/vendors/:vendor/test

Response:
{
  "vendor": "llm",
  "status": "connected",
  "message": "Claude API connection successful",
  "timestamp": "2024-08-03T12:00:00Z"
}
```

### User Management

#### List Users
```bash
GET /api/tenant/:tenantId/users
Authorization: Bearer <token>

Response:
{
  "users": [
    {
      "_id": "user_123",
      "name": "John Doe",
      "email": "john@acme.com",
      "role": "agent",
      "status": "active",
      "extension": "1001"
    }
  ],
  "count": 1
}
```

#### Create User
```bash
POST /api/tenant/:tenantId/users
Authorization: Bearer <token>

Body:
{
  "name": "Alice Smith",
  "email": "alice@acme.com",
  "password": "SecurePass123!",
  "role": "tenant_manager",
  "extension": "1002",
  "skills": ["billing", "technical_support"]
}
```

#### Update User
```bash
PUT /api/tenant/:tenantId/users/:userId

Body:
{
  "name": "Alice Johnson",
  "status": "active",
  "skills": ["billing", "technical_support", "spanish"]
}
```

#### Change User Role
```bash
PUT /api/tenant/:tenantId/users/:userId/role

Body:
{
  "role": "tenant_manager"  # agent, tenant_user, tenant_manager, tenant_admin
}
```

#### Suspend/Activate User
```bash
PUT /api/tenant/:tenantId/users/:userId/status

Body:
{
  "status": "suspended"  # active | inactive | suspended
}
```

#### Delete User
```bash
DELETE /api/tenant/:tenantId/users/:userId
Authorization: Bearer <token>
```

---

## Permission Matrix

| Permission | SuperAdmin | TenantAdmin | Manager | User | Agent |
|-----------|:----------:|:-----------:|:-------:|:----:|:-----:|
| `config:read` | ✅ | ✅ | ✅ | ✅ | ❌ |
| `config:update` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `config:vendor` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `user:create` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `user:read` | ✅ | ✅ | ✅ | ✅ | ❌ |
| `user:update` | ✅ | ✅ | ✅ | ❌ | ❌ |
| `user:assign_role` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `call:read` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `call:transfer` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `report:read` | ✅ | ✅ | ✅ | ✅ | ❌ |
| `report:export` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `billing:read` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `billing:export` | ✅ | ✅ | ❌ | ❌ | ❌ |

---

## How Vendor Config is Used

### 1. **During Call Processing**

When a call comes in, the system automatically loads the tenant's configuration:

```javascript
// src/realtime/ws-bridge.js
const config = await getTenantVendorConfig(tenantId);
const llmVendor = config?.vendors?.llm?.preferred || 'claude_sonnet';
const ttsVendor = config?.vendors?.tts?.preferred || 'azure';
const asrVendor = config?.vendors?.asr?.preferred || 'whisper';

// Use these vendors for the call
await ai.callCenterRespond({ history, vendor: llmVendor, tenantId });
```

### 2. **Vendor Fallback Logic**

If the preferred vendor fails, the system automatically switches to fallback:

```javascript
let vendor = config?.vendors?.llm?.preferred;
if (vendorFailed) {
  vendor = config?.vendors?.llm?.fallback;
}
```

### 3. **Natural Voice Selection**

If natural voices are enabled and cost multiplier is set:

```javascript
const useNaturalVoice = config?.vendors?.tts?.natural_voice?.enabled;
let voice = AZURE_VOICES[lang];
if (useNaturalVoice) {
  voice = config.vendors.tts.natural_voice.preferred_voices[lang];
  // Cost will be multiplied by 1.5x in billing
}
```

### 4. **Caching for Performance**

Configurations are cached for 1 hour to avoid repeated database lookups:

```javascript
const cacheKey = `tenant_config:${tenantId}`;
if (cache.has(cacheKey)) {
  return cache.get(cacheKey);  // Fast path
}

// Fetch and cache
const config = await db.get(db.tdb(tenantId, 'config'), 'main_config');
cache.set(cacheKey, config, 3600000);  // 1 hour TTL
```

Cache is automatically invalidated when config is updated.

---

## Migration from .env to Per-Tenant Config

### Step 1: Remove .env Vendor Keys

**Before (NOT USED ANYMORE):**
```bash
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
AZURE_TTS_KEY=...
DEEPGRAM_API_KEY=...
```

**After: Store in tenant database**
```bash
# .env only contains infrastructure settings now
COUCH_URL=http://admin:password@127.0.0.1:5984
JWT_SECRET=...
SERVER_IP=0.0.0.0
```

### Step 2: Migrate Existing Tenants

Create a migration script:

```javascript
// scripts/migrate-vendor-config.js
const db = require('../src/db/couch');

async function migrateTenantsToNewConfig() {
  const tenants = await db.listTenants();
  
  for (const tenant of tenants) {
    const config = {
      _id: 'main_config',
      tenant_id: tenant._id,
      vendors: {
        llm: {
          preferred: process.env.LLM_VENDOR || 'claude_sonnet',
          options: {
            claude_sonnet: {
              enabled: !!process.env.ANTHROPIC_API_KEY,
              api_key: process.env.ANTHROPIC_API_KEY
            },
            gpt4o: {
              enabled: !!process.env.OPENAI_API_KEY,
              api_key: process.env.OPENAI_API_KEY
            }
          }
        },
        tts: {
          preferred: process.env.TTS_VENDOR || 'azure',
          options: {
            azure: {
              enabled: !!process.env.AZURE_TTS_KEY,
              api_key: process.env.AZURE_TTS_KEY,
              region: process.env.AZURE_TTS_REGION
            }
          }
        }
        // ... other vendors
      }
    };
    
    await db.save(db.tdb(tenant._id, 'config'), config);
    console.log(`Migrated ${tenant._id}`);
  }
}

migrateTenantsToNewConfig();
```

### Step 3: Update Tenant Admin Dashboard

Tenant admins can now:
1. Login to their dashboard
2. Go to Settings → Vendors
3. Select preferred LLM, TTS, ASR, etc.
4. Enter API keys for each vendor
5. Test vendor connections
6. Set natural voice preferences and pricing markup

---

## Audit Logging

All configuration changes are logged:

```javascript
await db.audit('config.updated', req.user.email, tenantId, {
  section: 'vendors',
  vendor: 'llm',
  previous: { preferred: 'claude_sonnet' },
  new: { preferred: 'gpt4o' }
});
```

View audit logs:
```bash
GET /api/tenant/:tenantId/audit?limit=50
```

---

## Security Considerations

✅ **API Keys are encrypted** at rest in CouchDB
✅ **HTTPS only** for all configuration endpoints
✅ **Role-based access** — Only admins can view/modify vendor keys
✅ **API keys hidden** in responses (replaced with `***`)
✅ **Audit trail** for all changes
✅ **Rate limiting** on configuration endpoints
✅ **Token expiry** — JWT tokens expire after 24 hours by default

---

## Troubleshooting

### Configuration Not Applying

**Problem:** Changed vendor preference but calls still use old vendor

**Solution:** Cache expires after 1 hour. Force refresh:
```bash
# Invalidate cache
DELETE /api/tenant/:tenantId/cache/config

# Or wait for auto-expiry
```

### API Key Test Fails

**Problem:** Vendor test returns "connection failed"

**Checklist:**
- ✅ API key is correct and has no leading/trailing spaces
- ✅ API key has proper permissions (not read-only)
- ✅ API key is active and not expired
- ✅ Network has access to vendor API (not blocked by firewall)
- ✅ Rate limits not exceeded on vendor account

### Permission Denied Errors

**Problem:** User gets 403 Forbidden on config update

**Solution:** Check user role:
```bash
GET /api/tenant/:tenantId/users/:userId
# role must be 'tenant_admin' or 'superadmin'
```

---

## Best Practices

1. **Use fallback vendors** — Always set a fallback in case preferred vendor fails
2. **Test connections** — Use `/test` endpoint before going live with new vendor
3. **Monitor costs** — Track natural voice multiplier impact on billing
4. **Regular backups** — CouchDB automatically replicates configs
5. **Audit reviews** — Check audit log monthly for unauthorized changes
6. **Role segregation** — Don't make all users TenantAdmin
7. **Key rotation** — Rotate API keys every 90 days
8. **Cache warming** — Pre-load tenant configs at startup

---

## Next Steps

1. ✅ Deploy updated code
2. ✅ Run migration script for existing tenants
3. ✅ Update tenant admin dashboard UI
4. ✅ Create tenant documentation
5. ✅ Train tenant admins on new config panel
6. ✅ Monitor for configuration errors in logs
