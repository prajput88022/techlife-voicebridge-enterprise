#!/usr/bin/env node
'use strict';
require('dotenv').config();
const { initCouchDB, createTenant, listTenants, G } = require('../src/db/couch');
const bcrypt = require('bcryptjs');
const { v4 } = require('uuid');

(async () => {
  console.log('Setting up CouchDB…');
  await initCouchDB();

  // Superadmin
  const email = process.env.SUPERADMIN_EMAIL || 'superadmin@techlife.ai';
  const pass  = process.env.SUPERADMIN_PASS  || 'SuperAdmin@2024';
  const nano  = require('nano')(process.env.COUCH_URL);
  const saDb  = nano.use('vb_superadmins');
  const existing = await saDb.find({ selector: { email } }).catch(() => ({ docs: [] }));
  if (!existing.docs.length) {
    await saDb.insert({ _id:`sa_${v4()}`, type:'superadmin', email,
      password_hash: await bcrypt.hash(pass, 12), name:'Super Admin',
      created_at: new Date().toISOString() });
    console.log(`Superadmin created: ${email} / ${pass}`);
  }

  // Demo tenant
  const tenants = await listTenants();
  if (!tenants.length) {
    const id = await createTenant({
      name: 'Demo Corp', email: 'admin@democorp.com',
      plan: 'professional', timezone: 'Asia/Kolkata', currency: 'USD',
      languages: ['en','hi','es'],
    });
    console.log('Demo tenant created:', id);

    // Demo user
    const { createUser } = require('../src/tenant/manager');
    await createUser(id, { name:'Admin User', email:'admin@democorp.com', password:'Admin@1234', role:'admin', languages:['en','hi'] });
    await createUser(id, { name:'Agent One',  email:'agent1@democorp.com', password:'Agent@1234', role:'agent',  exten:'1001' });
    console.log('Demo users created');
  }

  console.log('Setup complete.');
  process.exit(0);
})();
