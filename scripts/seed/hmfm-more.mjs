#!/usr/bin/env node
/**
 * More demo data for the food manufacturer, so every section page lists records
 * (local development only). Run hmfm-demo.mjs first: this builds on its sites,
 * work centers, workstations, items, BOMs, routings and production orders.
 *
 *   node scripts/seed/hmfm-more.mjs                    # every section
 *   node scripts/seed/hmfm-more.mjs machines workforce # only these sections
 *
 * Same environment as hmfm-demo.mjs. Re-runnable: records whose code already exists
 * are reused; transactional records (events, readings, postings) are added only when
 * their list is still empty. A failed step is reported and the rest carries on.
 */
import { ORG_CODE, ORG_ID, USER_ID, advance, call, date, day, ensure, eventually, failures, items as rowsOf, list, step } from './lib.mjs';

console.log(`Seeding more data for ${ORG_CODE} (${ORG_ID}) as user ${USER_ID}`);
const only = new Set(process.argv.slice(2));
const want = (s) => only.size === 0 || only.has(s);

// -- shared lookups from the base seed ----------------------------------------------------------
const byCode = (rows, field = 'code') => Object.fromEntries(rows.map((r) => [r[field], r]));
const sites = byCode(await list('/api/v1/sites'));
const plant = sites['CMB-PLT'];
const warehouseSite = sites['BYG-WH'];
if (!plant) throw new Error('Run scripts/seed/hmfm-demo.mjs first (site CMB-PLT is missing)');
const departments = byCode(await list('/api/v1/departments'));
const lines = byCode(await list('/api/v1/production-lines'));
const wcs = byCode(await list('/api/v1/work-centers'));
const workstations = byCode(await list('/api/v1/workstations'));
const items = byCode(await list('/api/v1/items'));
const orders = await list('/api/v1/production-orders');
const members = await list('/api/v1/members');

/** Add rows to a list only while it is empty (for records without a natural key). */
async function whenEmpty(kind, listPath, fn) {
  const rows = await list(listPath);
  if (rows.length > 0) {
    console.log(`  = ${rows.length} ${kind} exist; not adding more`);
    return rows;
  }
  await fn();
  return list(listPath);
}

// =============================================================================================
// Machines & Resources
// =============================================================================================
const machines = {};
if (want('machines')) {
  console.log('\nMachine catalogs');
  const cats = {};
  for (const [c, name, description] of [
    ['MIXER', 'Mixers', 'Dough and batter mixers'],
    ['OVEN', 'Ovens', 'Baking ovens'],
    ['KETTLE', 'Cooking kettles', 'Steam-jacketed kettles'],
    ['FILLER', 'Fillers & cappers', 'Liquid filling and capping machines'],
    ['PACKER', 'Packing machines', 'Flow wrappers, labellers, cartoners'],
    ['LAB', 'Lab equipment', 'QC lab instruments'],
    ['UTILITY', 'Utilities', 'Boilers, compressors, chillers'],
  ]) {
    cats[c] = await ensure('category', '/api/v1/machine-categories', c, { code: c, name, description });
  }
  const makers = {};
  for (const [c, name, country, website] of [
    ['SANCASSIANO', 'Sancassiano S.p.A.', 'IT', 'https://www.sancassiano.com'],
    ['BAKERPERKINS', 'Baker Perkins', 'GB', 'https://www.bakerperkins.com'],
    ['FIRMAN', 'Firman Kettles', 'IN', null],
    ['SERAC', 'Serac Group', 'FR', 'https://www.serac-group.com'],
    ['ILAPAK', 'Ilapak', 'CH', 'https://www.ilapak.com'],
    ['ATLASCOPCO', 'Atlas Copco', 'SE', 'https://www.atlascopco.com'],
  ]) {
    makers[c] = await ensure('manufacturer', '/api/v1/machine-manufacturers', c, { code: c, name, country_code: country, website });
  }
  const reasons = {};
  for (const [c, name, category] of [
    ['BRK-MECH', 'Mechanical breakdown', 'unplanned'],
    ['BRK-ELEC', 'Electrical fault', 'unplanned'],
    ['CHG-OVER', 'Product changeover', 'planned'],
    ['CLEAN', 'Cleaning / CIP', 'planned'],
    ['PM', 'Preventive maintenance', 'maintenance'],
    ['NO-MAT', 'Waiting for material', 'external'],
    ['NO-OPR', 'No operator', 'external'],
    ['QA-HOLD', 'Quality hold', 'quality'],
  ]) {
    reasons[c] = await ensure('downtime reason', '/api/v1/downtime-reasons', c, { code: c, name, reason_category: category });
  }
  const caps = {};
  for (const [c, name, type] of [
    ['MIXING', 'Dough mixing', 'process'],
    ['BAKING', 'Continuous baking', 'process'],
    ['COOKING', 'Steam cooking', 'process'],
    ['HOT-FILL', 'Hot filling', 'process'],
    ['FLOW-WRAP', 'Flow wrapping', 'process'],
    ['LABELLING', 'Labelling', 'process'],
  ]) {
    caps[c] = await ensure('capability', '/api/v1/capability-definitions', c, { code: c, name, capability_type: type });
  }
  const specs = {};
  for (const [c, name, kind, unit, critical] of [
    ['CAPACITY-KG', 'Batch capacity', 'numeric', 'kg', true],
    ['POWER-KW', 'Rated power', 'numeric', 'kW', false],
    ['MAX-TEMP', 'Maximum temperature', 'numeric', '°C', true],
    ['SPEED-PPM', 'Rated speed', 'numeric', 'packs/min', false],
    ['FOOD-GRADE', 'Food-contact grade', 'text', null, true],
  ]) {
    specs[c] = await ensure('specification', '/api/v1/specification-definitions', c, { code: c, name, value_kind: kind, unit, is_critical: critical });
  }

  console.log('\nAsset locations');
  const locs = {};
  for (const [c, name, type, parent, description] of [
    ['PLT-MAIN', 'Main production building', 'building', null, null],
    ['HALL-BAKE', 'Bakery hall', 'line_area', 'PLT-MAIN', 'Line 1 area'],
    ['HALL-SAUCE', 'Sauce hall', 'line_area', 'PLT-MAIN', 'Line 2 area'],
    ['QC-LAB', 'QC laboratory', 'room', 'PLT-MAIN', null],
    ['UTIL-YARD', 'Utility yard', 'yard', null, 'Boiler house and compressors'],
  ]) {
    locs[c] = await ensure('location', `/api/v1/asset-locations?site_id=${plant.id}`, c, {
      site_id: plant.id,
      code: c,
      name,
      location_type: type,
      parent_location_id: parent ? locs[parent].id : null,
      description,
    }, { listPath: `/api/v1/asset-locations?site_id=${plant.id}` });
  }
  for (const l of Object.values(locs)) await step(`activate location ${l.code}`, () => advance('/api/v1/asset-locations', l, ['activate']));

  console.log('\nMachines');
  const existing = byCode(await list('/api/v1/machines'), 'machine_code');
  for (const [c, name, cat, maker, model, serial, year, crit, wc, line, loc, ws, cap, specRows] of [
    ['MC-MIX-01', 'Spiral Mixer 1 (200 kg)', 'MIXER', 'SANCASSIANO', 'SP-200', 'SC20-1187', 2019, 'B', 'MIX', 'L1-BAKERY', 'HALL-BAKE', 'MIX-01', 'MIXING', [['CAPACITY-KG', 200], ['POWER-KW', 22]]],
    ['MC-MIX-02', 'Spiral Mixer 2 (200 kg)', 'MIXER', 'SANCASSIANO', 'SP-200', 'SC20-1412', 2021, 'B', 'MIX', 'L1-BAKERY', 'HALL-BAKE', 'MIX-02', 'MIXING', [['CAPACITY-KG', 200], ['POWER-KW', 22]]],
    ['MC-OVN-01', 'Tunnel Oven 40 m', 'OVEN', 'BAKERPERKINS', 'TO-40G', 'BP-77310', 2017, 'A', 'BAKE', 'L1-BAKERY', 'HALL-BAKE', 'OVN-01', 'BAKING', [['MAX-TEMP', 300], ['POWER-KW', 85]]],
    ['MC-KET-01', 'Steam Kettle 1000 L #1', 'KETTLE', 'FIRMAN', 'SK-1000', 'FK-2231', 2020, 'A', 'COOK', 'L2-SAUCE', 'HALL-SAUCE', 'KET-01', 'COOKING', [['CAPACITY-KG', 1000], ['MAX-TEMP', 120]]],
    ['MC-KET-02', 'Steam Kettle 1000 L #2', 'KETTLE', 'FIRMAN', 'SK-1000', 'FK-2232', 2020, 'A', 'COOK', 'L2-SAUCE', 'HALL-SAUCE', 'KET-02', 'COOKING', [['CAPACITY-KG', 1000], ['MAX-TEMP', 120]]],
    ['MC-FIL-01', 'Piston Filler & Capper', 'FILLER', 'SERAC', 'H-12', 'SRC-55801', 2022, 'A', 'FILL', 'L2-SAUCE', 'HALL-SAUCE', 'FIL-01', 'HOT-FILL', [['SPEED-PPM', 60], ['FOOD-GRADE', 'SS316L']]],
    ['MC-PCK-01', 'Flow Wrapper', 'PACKER', 'ILAPAK', 'Carrera 500', 'ILA-9012', 2018, 'B', 'PACK', 'L1-BAKERY', 'HALL-BAKE', 'PCK-01', 'FLOW-WRAP', [['SPEED-PPM', 120]]],
    ['MC-PCK-02', 'Labeller & Cartoner', 'PACKER', 'ILAPAK', 'LC-2', 'ILA-9877', 2022, 'B', 'PACK', 'L2-SAUCE', 'HALL-SAUCE', 'PCK-02', 'LABELLING', [['SPEED-PPM', 80]]],
    ['MC-LAB-01', 'Brix Refractometer', 'LAB', null, 'RX-5000', 'AT-33190', 2023, 'C', 'QC', null, 'QC-LAB', 'QC-01', null, []],
    ['MC-CMP-01', 'Air Compressor 37 kW', 'UTILITY', 'ATLASCOPCO', 'GA37', 'AC-GA37-551', 2016, 'A', null, null, 'UTIL-YARD', null, null, [['POWER-KW', 37]]],
  ]) {
    let m = existing[c];
    if (!m) {
      m = await step(`machine ${c}`, () =>
        call('POST', '/api/v1/machines', {
          site_id: plant.id,
          machine_code: c,
          name,
          category_id: cats[cat].id,
          manufacturer_id: maker ? makers[maker].id : null,
          model,
          serial_number: serial,
          year_built: year,
          asset_number: `FA-${c.slice(3)}`,
          criticality: crit,
          purchase_date: `${year}-01-15`,
          installation_date: `${year}-03-01`,
          commissioning_date: `${year}-03-20`,
          warranty_start_date: `${year}-03-20`,
          warranty_end_date: `${year + 2}-03-19`,
          work_center_id: wc ? wcs[wc]?.id ?? null : null,
          production_line_id: line ? lines[line]?.id ?? null : null,
          department_id: departments[c === 'MC-CMP-01' ? 'MAINT' : c === 'MC-LAB-01' ? 'QA' : 'PROD']?.id ?? null,
          location_id: locs[loc].id,
        }),
      );
      if (!m) continue;
      console.log(`  + machine ${c}`);
      await step(`activate ${c}`, () => advance('/api/v1/machines', m, ['activate']));
      if (ws && workstations[ws]) {
        await step(`assign ${c}`, () => call('POST', `/api/v1/machines/${m.id}/workstation-assignments`, { workstation_id: workstations[ws].id }));
      }
      for (const [spec, value] of specRows) {
        const def = specs[spec];
        await step(`spec ${c} ${spec}`, () =>
          call('POST', `/api/v1/machines/${m.id}/specifications`, {
            definition_id: def.id,
            ...(typeof value === 'number' ? { numeric_value: value } : { text_value: value }),
            source: 'nameplate',
          }),
        );
      }
      if (cap) {
        await step(`capability ${c}`, () =>
          call('POST', `/api/v1/machines/${m.id}/capabilities`, {
            capability_definition_id: caps[cap].id,
            limits: specRows
              .filter(([s]) => s === 'CAPACITY-KG' || s === 'MAX-TEMP')
              .map(([s, v]) => ({ parameter_code: s, parameter_name: specs[s].name, minimum_value: 0, maximum_value: v, unit: specs[s].unit })),
          }),
        );
      }
    } else {
      console.log(`  = machine ${c}`);
    }
    machines[c] = m;
  }
  Object.assign(machines, byCode(await list('/api/v1/machines'), 'machine_code'));

  console.log('\nMachine meters');
  for (const m of Object.values(machines)) {
    if (!m.machine_code?.startsWith('MC-')) continue;
    await step(`meter ${m.machine_code}`, async () => {
      let meter = (await list(`/api/v1/machines/${m.id}/meters`))[0];
      meter ??= await call('POST', `/api/v1/machines/${m.id}/meters`, {
        code: 'RUN-HRS',
        name: 'Running hours',
        meter_type: 'running_hours',
        unit: 'h',
        initial_value: 3000,
      });
      // The meter's initial value is its first reading; an hour meter cannot then advance
      // faster than the clock, so later readings come from real use.
    });
  }

  console.log('\nMachine status, availability & events');
  for (const [c, seq] of [
    ['MC-MIX-01', [['setup', null], ['running', null], ['idle', null], ['running', null]]],
    ['MC-MIX-02', [['running', null], ['waiting_for_material', 'NO-MAT'], ['running', null]]],
    ['MC-OVN-01', [['setup', null], ['running', null], ['unplanned_downtime', 'BRK-ELEC'], ['running', null]]],
    ['MC-KET-01', [['running', null], ['changeover', 'CHG-OVER'], ['running', null]]],
    ['MC-KET-02', [['planned_downtime', 'CLEAN'], ['idle', null]]],
    ['MC-FIL-01', [['running', null], ['faulted', 'BRK-MECH']]],
    ['MC-PCK-01', [['running', null]]],
    ['MC-PCK-02', [['running', null], ['under_maintenance', 'PM']]],
    ['MC-LAB-01', [['idle', null]]],
    ['MC-CMP-01', [['running', null]]],
  ]) {
    const m = machines[c];
    if (!m || m.operational_status !== 'offline') continue;
    await step(`status ${c}`, async () => {
      for (const [status, reason] of seq) {
        await call('POST', `/api/v1/machines/${m.id}/status-transitions`, {
          status,
          reason_code_id: reason ? reasons[reason].id : null,
          reason: reason ? reasons[reason].name : null,
        });
      }
    });
    console.log(`  + status history ${c}`);
  }
  for (const [c, type, from, to, reason] of [
    ['MC-OVN-01', 'planned_maintenance', 3, 3, 'Burner service'],
    ['MC-KET-02', 'planned_maintenance', 5, 5, 'Steam valve replacement'],
    ['MC-FIL-01', 'reserved', 2, 3, 'Export run - Maldives'],
    ['MC-MIX-02', 'unavailable', 8, 9, 'Gearbox overhaul'],
  ]) {
    const m = machines[c];
    if (!m) continue;
    const have = await call('GET', `/api/v1/machines/${m.id}/availability`).catch(() => null);
    if ((have?.periods ?? have?.items ?? []).length) continue;
    await step(`availability ${c}`, () =>
      call('POST', `/api/v1/machines/${m.id}/availability-periods`, {
        availability_type: type,
        start_at: day(from, 6),
        end_at: day(to, 14),
        reason,
      }),
    );
  }
  for (const [c, type, summary] of [
    ['MC-OVN-01', 'inspection.burner_check', 'Burner flame inspection passed'],
    ['MC-FIL-01', 'note.operator_remark', 'Nozzle 4 dripping; seals ordered'],
    ['MC-MIX-01', 'calibration.load_cell', 'Load cell calibrated'],
  ]) {
    const m = machines[c];
    if (!m) continue;
    await step(`event ${c}`, async () => {
      const history = await call('GET', `/api/v1/machines/${m.id}/history?limit=100`);
      if (JSON.stringify(history).includes(summary)) return;
      await call('POST', `/api/v1/machines/${m.id}/events`, { event_type: type, summary, occurred_at: day(-2, 10) });
      console.log(`  + event ${c}`);
    });
  }

  console.log('\nSensors');
  const integ = await step('sensor integration', async () => {
    const have = await list(`/api/v1/sensor-integrations?site_id=${plant.id}`);
    return (
      have.find((i) => i.code === 'EDGE-01') ??
      (await call('POST', '/api/v1/sensor-integrations', { site_id: plant.id, code: 'EDGE-01', name: 'Plant edge gateway', integration_type: 'edge_device' }))
    );
  });
  const sensors = byCode(await list('/api/v1/sensors'), 'sensor_code');
  for (const [c, name, type, unit, machine, max, min] of [
    ['TS-OVN-Z1', 'Oven zone 1 temperature', 'temperature', '°C', 'MC-OVN-01', 230, 170],
    ['TS-OVN-Z2', 'Oven zone 2 temperature', 'temperature', '°C', 'MC-OVN-01', 240, 180],
    ['TS-KET-01', 'Kettle 1 product temperature', 'temperature', '°C', 'MC-KET-01', 105, null],
    ['PS-KET-01', 'Kettle 1 steam pressure', 'pressure', 'bar', 'MC-KET-01', 3, null],
    ['VB-MIX-01', 'Mixer 1 gearbox vibration', 'vibration', 'mm/s', 'MC-MIX-01', 7.1, null],
    ['CT-FIL-01', 'Filler bottle counter', 'production_count', 'bottles', 'MC-FIL-01', null, null],
    ['PS-CMP-01', 'Compressor discharge pressure', 'air_pressure', 'bar', 'MC-CMP-01', 8.5, 6],
  ]) {
    let s = sensors[c];
    if (s) console.log(`  = sensor ${c}`);
    else s = await step(`sensor ${c}`, () =>
      call('POST', '/api/v1/sensors', {
        site_id: plant.id,
        sensor_code: c,
        name,
        measurement_type: type,
        unit,
        integration_id: integ?.id ?? null,
        external_id: `edge01/${c.toLowerCase()}`,
        sampling_interval_seconds: 30,
      }),
    );
    if (!s) continue;
    if (!s.machine_id && machines[machine]) {
      await step(`install ${c}`, () => call('POST', `/api/v1/sensors/${s.id}/install`, { machine_id: machines[machine].id }, s.version));
    }
    if (sensors[c]) continue;
    console.log(`  + sensor ${c}`);
    if (max !== null) await step(`threshold ${c}`, () => call('POST', `/api/v1/sensors/${s.id}/thresholds`, { threshold_type: 'max', severity: 'critical', value: max }));
    if (min !== null) await step(`threshold ${c}`, () => call('POST', `/api/v1/sensors/${s.id}/thresholds`, { threshold_type: 'min', severity: 'warning', value: min }));
  }
}

// =============================================================================================
// Workforce
// =============================================================================================
const WF = '/api/v1/workforce';
const employees = {};
if (want('workforce')) {
  console.log('\nWorkforce catalogs');
  const jobs = {};
  for (const [c, name] of [
    ['PLANT-MGR', 'Plant Manager'],
    ['PROD-SUP', 'Production Supervisor'],
    ['MACH-OPR', 'Machine Operator'],
    ['BAKER', 'Baker'],
    ['MAINT-TECH', 'Maintenance Technician'],
    ['ELEC-TECH', 'Electrical Technician'],
    ['QA-OFF', 'QA Officer'],
    ['STORE-KPR', 'Storekeeper'],
    ['PLANNER', 'Production Planner'],
  ]) {
    jobs[c] = await ensure('job title', `${WF}/job-titles`, c, { code: c, name });
  }
  const cats = {};
  for (const [c, name, kind] of [
    ['OPR', 'Operators', 'operator'],
    ['TECH', 'Technicians', 'technician'],
    ['SUP', 'Supervisors', 'supervisor'],
    ['MGR', 'Managers', 'manager'],
    ['INSP', 'Inspectors', 'inspector'],
    ['LOG', 'Logistics', 'logistics'],
    ['ADM', 'Administrative', 'administrative'],
  ]) {
    cats[c] = await ensure('employee category', `${WF}/employee-categories`, c, { code: c, name, category_kind: kind });
  }
  const skillCats = {};
  for (const [c, name] of [
    ['PROCESS', 'Process operation'],
    ['ENGG', 'Engineering'],
    ['FOODSAFE', 'Food safety'],
  ]) {
    skillCats[c] = await ensure('skill category', `${WF}/skill-categories`, c, { code: c, name });
  }
  const scale = await ensure('proficiency scale', `${WF}/proficiency-scales`, 'STD-4', {
    code: 'STD-4',
    name: 'Standard 4-level scale',
    levels: [
      { rank: 1, code: 'L1', name: 'Trainee' },
      { rank: 2, code: 'L2', name: 'Competent' },
      { rank: 3, code: 'L3', name: 'Proficient' },
      { rank: 4, code: 'L4', name: 'Expert / trainer' },
    ],
  });
  const skills = {};
  for (const [c, name, cat, months] of [
    ['SK-MIXING', 'Dough mixing', 'PROCESS', 24],
    ['SK-OVEN', 'Tunnel oven operation', 'PROCESS', 24],
    ['SK-COOKING', 'Sauce cooking', 'PROCESS', 24],
    ['SK-FILLING', 'Hot filling & capping', 'PROCESS', 24],
    ['SK-PACKING', 'Packing line operation', 'PROCESS', 36],
    ['SK-MECH', 'Mechanical maintenance', 'ENGG', null],
    ['SK-ELEC', 'Electrical maintenance', 'ENGG', null],
    ['SK-HACCP', 'HACCP monitoring', 'FOODSAFE', 12],
    ['SK-LAB', 'Lab testing (Brix, pH)', 'FOODSAFE', 12],
  ]) {
    skills[c] = await ensure('skill', `${WF}/skills`, c, {
      code: c,
      name,
      skill_category_id: skillCats[cat].id,
      proficiency_scale_id: scale.id,
      reassessment_months: months,
    });
  }
  const certTypes = {};
  for (const [c, name, authority, months] of [
    ['CT-FOODHYG', 'Food Hygiene Certificate', 'Public Health Inspector', 24],
    ['CT-FORKLIFT', 'Forklift Operator Licence', 'NAITA', 36],
    ['CT-ELEC', 'Electrical Wireman Licence', 'Public Utilities Commission', 60],
    ['CT-BOILER', 'Boiler Operator Certificate', 'Dept. of Labour', 24],
    ['CT-FIRSTAID', 'First Aid', 'Red Cross', 24],
  ]) {
    certTypes[c] = await ensure('certification type', `${WF}/certification-types`, c, {
      code: c,
      name,
      issuing_authority: authority,
      validity_months: months,
      renewal_warning_days: 45,
    });
  }

  console.log('\nEmployees');
  const staff = [
    // number, first, last, job, category, department, skills [[code, rank]], certs [[type, issuedDaysAgo]]
    ['E-1001', 'Nimal', 'Perera', 'PLANT-MGR', 'MGR', 'PROD', [], [['CT-FIRSTAID', 300]], true],
    ['E-1002', 'Sanduni', 'Fernando', 'PROD-SUP', 'SUP', 'PROD', [['SK-OVEN', 4], ['SK-MIXING', 4], ['SK-HACCP', 3]], [['CT-FOODHYG', 200]]],
    ['E-1003', 'Kasun', 'Jayasinghe', 'PROD-SUP', 'SUP', 'PROD', [['SK-COOKING', 4], ['SK-FILLING', 3]], [['CT-FOODHYG', 690]]],
    ['E-1004', 'Ruwan', 'Silva', 'BAKER', 'OPR', 'PROD', [['SK-MIXING', 3], ['SK-OVEN', 2]], [['CT-FOODHYG', 120]]],
    ['E-1005', 'Dilani', 'Wickramasinghe', 'BAKER', 'OPR', 'PROD', [['SK-MIXING', 2], ['SK-PACKING', 3]], [['CT-FOODHYG', 400]]],
    ['E-1006', 'Tharindu', 'Bandara', 'MACH-OPR', 'OPR', 'PROD', [['SK-OVEN', 3], ['SK-PACKING', 2]], [['CT-FOODHYG', 60]]],
    ['E-1007', 'Ishara', 'Gunawardena', 'MACH-OPR', 'OPR', 'PROD', [['SK-COOKING', 3], ['SK-FILLING', 2]], [['CT-FOODHYG', 700]]],
    ['E-1008', 'Chamara', 'Rathnayake', 'MACH-OPR', 'OPR', 'PROD', [['SK-FILLING', 3], ['SK-PACKING', 3]], [['CT-FOODHYG', 150]]],
    ['E-1009', 'Malini', 'Herath', 'MACH-OPR', 'OPR', 'PROD', [['SK-PACKING', 2]], []],
    ['E-1010', 'Pradeep', 'Kumara', 'MAINT-TECH', 'TECH', 'MAINT', [['SK-MECH', 4]], [['CT-BOILER', 600]]],
    ['E-1011', 'Lahiru', 'Senanayake', 'ELEC-TECH', 'TECH', 'MAINT', [['SK-ELEC', 3], ['SK-MECH', 2]], [['CT-ELEC', 900]]],
    ['E-1012', 'Hiruni', 'de Alwis', 'QA-OFF', 'INSP', 'QA', [['SK-HACCP', 4], ['SK-LAB', 3]], [['CT-FOODHYG', 90]]],
    ['E-1013', 'Asanka', 'Dissanayake', 'STORE-KPR', 'LOG', 'STORES', [], [['CT-FORKLIFT', 1060]]],
    ['E-1014', 'Shalini', 'Rajapaksha', 'PLANNER', 'ADM', 'PLAN', [], []],
  ];
  const have = byCode(await list(`${WF}/employees`), 'employee_number');
  for (const [num, first, last, job, cat, dept, sk, certs, isOwner] of staff) {
    if (have[num]) {
      employees[num] = have[num];
      console.log(`  = employee ${num}`);
      continue;
    }
    const e = await step(`employee ${num}`, () =>
      eventually(
        () =>
          call('POST', `${WF}/employees`, {
            employee_number: num,
            first_name: first,
            last_name: last,
            work_email: `${first}.${last}`.toLowerCase().replace(/\s+/g, '') + '@hmfm.example',
            work_phone: `+94 77 ${num.slice(2)} ${String(100 + Number(num.slice(2)) % 900).padStart(3, '0')}`,
            job_title_id: jobs[job].id,
            employee_category_id: cats[cat].id,
            department_id: departments[dept]?.id ?? null,
            primary_site_id: plant.id,
            employment_start_date: `20${18 + (Number(num.slice(2)) % 7)}-0${1 + (Number(num.slice(2)) % 9)}-01`,
            user_id: isOwner ? USER_ID : null,
          }),
        `employee ${num} references`,
      ),
    );
    if (!e) continue;
    employees[num] = e;
    console.log(`  + employee ${num} ${first} ${last}`);
    for (const [skill, rank] of sk) {
      await step(`skill ${num} ${skill}`, () =>
        call('POST', `${WF}/employees/${e.id}/skill-assessments`, {
          skill_id: skills[skill].id,
          level_rank: rank,
          method: rank >= 3 ? 'practical_test' : 'observation',
          assessed_at: day(-60),
          assessor_name: 'Sanduni Fernando',
        }),
      );
    }
    for (const [type, ago] of certs) {
      const months = { 'CT-FOODHYG': 24, 'CT-FORKLIFT': 36, 'CT-ELEC': 60, 'CT-BOILER': 24, 'CT-FIRSTAID': 24 }[type];
      const issued = new Date(Date.now() - ago * 864e5);
      const expires = new Date(issued);
      expires.setMonth(expires.getMonth() + months);
      await step(`cert ${num} ${type}`, () =>
        call('POST', `${WF}/employees/${e.id}/certifications`, {
          certification_type_id: certTypes[type].id,
          certificate_number: `${type.slice(3)}-${num.slice(2)}-${issued.getFullYear()}`,
          issued_by: certTypes[type].issuing_authority,
          issued_on: issued.toISOString().slice(0, 10),
          expires_on: expires.toISOString().slice(0, 10),
        }),
      );
    }
  }
  // Reporting lines: operators report to their supervisor.
  for (const [num, mgr] of [['E-1002', 'E-1001'], ['E-1003', 'E-1001'], ['E-1004', 'E-1002'], ['E-1005', 'E-1002'], ['E-1006', 'E-1002'], ['E-1007', 'E-1003'], ['E-1008', 'E-1003'], ['E-1009', 'E-1003']]) {
    const e = employees[num];
    if (!e || e.reporting_manager_id || !employees[mgr]) continue;
    await step(`manager ${num}`, () => call('PATCH', `${WF}/employees/${e.id}`, { reporting_manager_id: employees[mgr].id }, e.version));
  }

  console.log('\nQualification requirements');
  await whenEmpty('requirements', `${WF}/requirements`, async () => {
    for (const [wc, skill, rank, role] of [
      ['MIX', 'SK-MIXING', 2, 'operator'],
      ['BAKE', 'SK-OVEN', 2, 'operator'],
      ['COOK', 'SK-COOKING', 2, 'operator'],
      ['FILL', 'SK-FILLING', 2, 'operator'],
      ['PACK', 'SK-PACKING', 1, 'operator'],
      ['QC', 'SK-LAB', 2, 'inspector'],
    ]) {
      await step(`requirement ${wc}`, () =>
        call('POST', `${WF}/requirements`, {
          site_id: plant.id,
          target_type: 'work_center',
          target_id: wcs[wc].id,
          requirement_type: 'skill',
          skill_id: skills[skill].id,
          min_level_rank: rank,
          assignment_role: role,
        }),
      );
    }
    await step('requirement BAKE cert', () =>
      call('POST', `${WF}/requirements`, {
        site_id: plant.id,
        target_type: 'work_center',
        target_id: wcs.BAKE.id,
        requirement_type: 'certification',
        certification_type_id: certTypes['CT-FOODHYG'].id,
      }),
    );
  });

  console.log('\nShifts & policies');
  await ensure('working time policy', `${WF}/working-time-policies`, 'STD-8H', {
    site_id: plant.id,
    code: 'STD-8H',
    name: 'Standard 8-hour shifts',
    daily_regular_minutes: 480,
    weekly_regular_minutes: 2880,
    self_clock_allowed: true,
  });
  const shifts = {};
  for (const [c, name, start, end, color] of [
    ['MORNING', 'Morning shift', '06:00', '14:00', '#f59f00'],
    ['EVENING', 'Evening shift', '14:00', '22:00', '#1c7ed6'],
    ['NIGHT', 'Night shift', '22:00', '06:00', '#5f3dc4'],
    ['GENERAL', 'General (office) hours', '08:00', '17:00', '#2b8a3e'],
  ]) {
    shifts[c] = await ensure('shift', `${WF}/shifts`, c, {
      site_id: plant.id,
      code: c,
      name,
      start_time: start,
      end_time: end,
      color,
      breaks: c === 'GENERAL'
        ? [{ name: 'Lunch', start_offset_minutes: 240, duration_minutes: 60 }]
        : [{ name: 'Meal break', start_offset_minutes: 240, duration_minutes: 30, is_paid: true }],
    });
  }
  const rotation = await ensure('shift pattern', `${WF}/shift-patterns`, 'ROT-2x2', {
    site_id: plant.id,
    code: 'ROT-2x2',
    name: '2 mornings, 2 evenings, 2 off',
    cycle_length_days: 6,
    days: [
      { day_number: 1, shift_id: shifts.MORNING.id },
      { day_number: 2, shift_id: shifts.MORNING.id },
      { day_number: 3, shift_id: shifts.EVENING.id },
      { day_number: 4, shift_id: shifts.EVENING.id },
      { day_number: 5, shift_id: null },
      { day_number: 6, shift_id: null },
    ],
  });

  console.log('\nShift assignments');
  const from = date(-21);
  for (const [num, shift] of [
    ['E-1001', 'GENERAL'], ['E-1002', 'MORNING'], ['E-1003', 'MORNING'], ['E-1004', 'MORNING'], ['E-1005', 'MORNING'],
    ['E-1006', 'EVENING'], ['E-1007', 'MORNING'], ['E-1008', 'EVENING'], ['E-1009', 'ROT'], ['E-1010', 'MORNING'],
    ['E-1011', 'EVENING'], ['E-1012', 'GENERAL'], ['E-1013', 'GENERAL'], ['E-1014', 'GENERAL'],
  ]) {
    const e = employees[num];
    if (!e) continue;
    await step(`shift assignment ${num}`, async () => {
      if ((await list(`${WF}/employees/${e.id}/shift-assignments`)).length) return;
      await call('POST', `${WF}/employees/${e.id}/shift-assignments`, shift === 'ROT'
        ? { site_id: plant.id, shift_pattern_id: rotation.id, pattern_anchor_date: from, effective_from: from }
        : { site_id: plant.id, shift_id: shifts[shift].id, effective_from: from });
      console.log(`  + ${num} → ${shift}`);
    });
  }
  await step('generate shift instances', () => call('POST', `${WF}/shift-instances/generate`, { site_id: plant.id, from: date(-14), to: date(14) }));

  console.log('\nWorkstation assignments');
  for (const [num, ws] of [['E-1004', 'MIX-01'], ['E-1005', 'PCK-01'], ['E-1006', 'OVN-01'], ['E-1007', 'KET-01'], ['E-1008', 'FIL-01'], ['E-1009', 'PCK-02'], ['E-1012', 'QC-01']]) {
    const e = employees[num];
    if (!e || !workstations[ws]) continue;
    await step(`workstation ${num}`, async () => {
      if ((await list(`${WF}/employees/${e.id}/workstation-assignments`)).length) return;
      await eventually(
        () => call('POST', `${WF}/employees/${e.id}/workstation-assignments`, { workstation_id: workstations[ws].id, assignment_type: 'default', start_at: day(-14, 6), override_reason: 'Trained on the job; assessment booked' }),
        'workstation projection',
      );
      console.log(`  + ${num} @ ${ws}`);
    });
  }

  console.log('\nAttendance devices');
  const integ = await step('attendance integration', async () =>
    (await list(`${WF}/attendance/integrations`)).find((i) => i.code === 'ZK-BIO') ??
    call('POST', `${WF}/attendance/integrations`, { site_id: plant.id, code: 'ZK-BIO', name: 'ZKTeco BioTime', provider: 'ZKTeco', integration_type: 'device_gateway' }),
  );
  const devices = await list(`${WF}/attendance/devices`);
  for (const [c, name, type, loc] of [
    ['GATE-01', 'Main gate fingerprint reader', 'biometric_fingerprint', 'Security gate'],
    ['CANT-01', 'Canteen RFID reader', 'rfid_reader', 'Canteen entrance'],
  ]) {
    if (devices.some((d) => d.device_code === c)) continue;
    await step(`device ${c}`, () =>
      call('POST', `${WF}/attendance/devices`, { site_id: plant.id, integration_id: integ?.id ?? null, device_code: c, name, device_type: type, manufacturer: 'ZKTeco', location_description: loc }),
    );
  }

  console.log('\nAttendance (last 7 days)');
  const events = await list(`${WF}/attendance/events?from=${date(-10)}&to=${date(1)}`).catch(() => []);
  if (events.length) console.log(`  = ${events.length} attendance events exist`);
  else {
    const starts = { MORNING: 6, EVENING: 14, GENERAL: 8 };
    const plan = { 'E-1001': 'GENERAL', 'E-1002': 'MORNING', 'E-1003': 'MORNING', 'E-1004': 'MORNING', 'E-1005': 'MORNING', 'E-1006': 'EVENING', 'E-1007': 'MORNING', 'E-1008': 'EVENING', 'E-1010': 'MORNING', 'E-1011': 'EVENING', 'E-1012': 'GENERAL', 'E-1013': 'GENERAL', 'E-1014': 'GENERAL' };
    for (let d = -7; d <= -1; d++) {
      for (const [num, shift] of Object.entries(plan)) {
        const e = employees[num];
        if (!e) continue;
        const seed = (Number(num.slice(2)) * 7 + d * 13) & 0xff;
        if (seed % 11 === 0) continue; // absent
        const late = seed % 5 === 0 ? 12 + (seed % 20) : seed % 6;
        const hours = shift === 'GENERAL' ? 9 : 8;
        const overtime = seed % 7 === 0 ? 90 : 0;
        const missingOut = seed % 23 === 0;
        await step(`attendance ${num} ${d}`, async () => {
          await call('POST', `${WF}/attendance/events`, { employee_id: e.id, event_type: 'clock_in', occurred_at: day(d, starts[shift], late - 10) });
          if (!missingOut) {
            await call('POST', `${WF}/attendance/events`, { employee_id: e.id, event_type: 'clock_out', occurred_at: day(d, starts[shift] + hours, (seed % 9) + overtime) });
          }
        });
      }
    }
    await step('reconcile attendance', () => call('POST', `${WF}/attendance/reconcile`, { site_id: plant.id, from: date(-8), to: date(0) }));
    console.log('  + attendance events, reconciled');
  }
  await step('working-hours adjustment', async () => {
    if ((await list(`${WF}/adjustments`)).length) return;
    const rows = await list(`${WF}/working-hours?from=${date(-8)}&to=${date(0)}`);
    const r = rows.find((x) => x.employee_id === employees['E-1006']?.id) ?? rows[0];
    if (!r) return;
    await call('POST', `${WF}/working-hours/adjustments`, { working_time_record_id: r.id, category: 'overtime', minutes: 60, reason: 'Stayed back to finish oven clean-down' });
    console.log('  + working-hours adjustment');
  });

  console.log('\nAvailability (leave, training)');
  await whenEmpty('availability periods', `${WF}/availability-periods`, async () => {
    for (const [num, type, from, to, reason, approve] of [
      ['E-1005', 'leave', 3, 5, 'Annual leave', true],
      ['E-1009', 'training', 1, 1, 'Food hygiene refresher', true],
      ['E-1011', 'leave', 7, 9, 'Family function', false],
      ['E-1007', 'absence', -2, -2, 'Sick leave', true],
    ]) {
      const e = employees[num];
      if (!e) continue;
      await step(`availability ${num}`, () =>
        call('POST', `${WF}/employees/${e.id}/availability-periods`, { availability_type: type, start_at: day(from, 0), end_at: day(to, 23, 59), reason, approve }),
      );
    }
  });

  console.log('\nTask assignments');
  await whenEmpty('task assignments', `${WF}/task-assignments`, async () => {
    for (const [num, ref, machine, from, hours] of [
      ['E-1010', 'PM-OVN-01 burner service', 'MC-OVN-01', 3, 4],
      ['E-1011', 'Filler nozzle seal replacement', 'MC-FIL-01', 1, 3],
      ['E-1010', 'Compressor oil change', 'MC-CMP-01', 2, 2],
    ]) {
      const e = employees[num];
      const m = machines[machine] ?? (await list('/api/v1/machines')).find((x) => x.machine_code === machine);
      if (!e) continue;
      await step(`task ${ref}`, () =>
        eventually(
          () =>
            call('POST', `${WF}/task-assignments`, {
              site_id: plant.id,
              employee_id: e.id,
              task_source: 'maintenance',
              external_reference: ref,
              machine_id: m?.id ?? null,
              planned_start_at: day(from, 8),
              planned_end_at: day(from, 8 + hours),
              override_reason: 'Demo data',
            }),
          'machine projection',
        ),
      );
    }
  });
}

// =============================================================================================
// Maintenance
// =============================================================================================
const MT = '/api/v1/maintenance';
if (want('maintenance')) {
  const machinesByCode = byCode(await list('/api/v1/machines'), 'machine_code');
  const emps = byCode(await list(`${WF}/employees`), 'employee_number');
  const skills = byCode(await list(`${WF}/skills`));

  console.log('\nMaintenance configuration');
  if (!(await list(`${MT}/work-order-types`)).length) await step('work order types', () => call('POST', `${MT}/work-order-types/seed-defaults`, {}));
  if (!(await list(`${MT}/failure-codes`)).length) await step('failure codes', () => call('POST', `${MT}/failure-codes/seed-defaults`, {}));
  const types = await list(`${MT}/work-order-types`);
  const codes = await list(`${MT}/failure-codes`);
  const type = (cat) => types.find((t) => t.category === cat && !t.requires_approval && !t.requires_inspection) ?? types.find((t) => t.category === cat);
  const code = (kind, i = 0) => codes.filter((c) => c.code_type === kind)[i];
  console.log(`  ${types.length} work order types, ${codes.length} failure codes`);

  await whenEmpty('labor rates', `${MT}/labor-rates`, async () => {
    for (const [name, rate, emp] of [
      ['Technician standard rate', '1250', null],
      ['Senior technician rate', '1650', 'E-1010'],
      ['Electrician rate', '1500', 'E-1011'],
      ['Contractor call-out rate', '3500', null],
    ]) {
      await step(`labor rate ${name}`, () =>
        call('POST', `${MT}/labor-rates`, { site_id: plant.id, employee_id: emp ? emps[emp]?.id ?? null : null, name, hourly_rate: rate, valid_from: '2026-01-01' }),
      );
    }
  });
  const teams = {};
  for (const [c, name, sup, members] of [
    ['MECH', 'Mechanical team', 'E-1010', ['E-1010']],
    ['ELEC', 'Electrical & instrumentation', 'E-1011', ['E-1011']],
  ]) {
    teams[c] = await step(`team ${c}`, () =>
      eventually(() => ensure('team', `${MT}/teams`, c, { site_id: plant.id, code: c, name, supervisor_employee_id: emps[sup]?.id ?? null }), 'employee projection'),
    );
    for (const m of members) {
      if (teams[c] && emps[m] && !(teams[c].members ?? []).some((x) => x.employee_id === emps[m].id)) {
        await step(`team member ${m}`, () =>
          call('POST', `${MT}/teams/${teams[c].id}/members`, { employee_id: emps[m].id }, teams[c].version).catch((e) => (e.problem?.code === 'ALREADY_MEMBER' ? null : Promise.reject(e))),
        );
      }
    }
  }

  console.log('\nProcedures & preventive plans');
  const procs = {};
  for (const [c, name, steps] of [
    ['SOP-OVN-PM', 'Tunnel oven monthly PM', [
      ['Isolate gas supply and lock out', 'action', null, null, null, 10],
      ['Inspect burner flame pattern', 'check', null, null, null, 15],
      ['Measure belt tension', 'measurement', 'N', 900, 1100, 10],
      ['Lubricate drive chain', 'action', null, null, null, 20],
    ]],
    ['SOP-MIX-PM', 'Spiral mixer quarterly PM', [
      ['Check gearbox oil level', 'check', null, null, null, 5],
      ['Measure gearbox vibration', 'measurement', 'mm/s', 0, 7.1, 10],
      ['Inspect bowl seals', 'check', null, null, null, 10],
    ]],
    ['SOP-CMP-PM', 'Compressor 2000 h service', [
      ['Replace oil filter', 'action', null, null, null, 20],
      ['Replace air filter', 'action', null, null, null, 15],
      ['Check discharge pressure', 'measurement', 'bar', 6, 8.5, 5],
    ]],
    ['SOP-FIL-CIP', 'Filler weekly CIP & inspection', [
      ['Run CIP cycle (caustic 1.5%, 80 °C)', 'action', null, null, null, 45],
      ['Inspect nozzle seals', 'check', null, null, null, 15],
    ]],
  ]) {
    const p = await ensure('procedure', `${MT}/procedures`, c, {
      code: c,
      name,
      steps: steps.map(([instruction, step_type, unit, min, max, minutes]) => ({ instruction, step_type, unit, min_value: min, max_value: max, estimated_minutes: minutes })),
    });
    procs[c] = await step(`activate ${c}`, () => p.status === 'active' ? p : advance(`${MT}/procedures`, p, ['activate'])) ?? p;
  }
  const pmType = type('preventive');
  for (const [c, name, proc, minutes, machine, freq, interval, parts] of [
    ['PM-OVN-M', 'Tunnel oven monthly PM', 'SOP-OVN-PM', 120, 'MC-OVN-01', 'monthly', 1, [['RM-SALT', '0']]],
    ['PM-MIX-Q', 'Mixer quarterly PM', 'SOP-MIX-PM', 45, 'MC-MIX-01', 'quarterly', 1, []],
    ['PM-MIX2-Q', 'Mixer 2 quarterly PM', 'SOP-MIX-PM', 45, 'MC-MIX-02', 'quarterly', 1, []],
    ['PM-CMP-2K', 'Compressor 2000 h service', 'SOP-CMP-PM', 60, 'MC-CMP-01', 'monthly', 3, []],
    ['PM-FIL-W', 'Filler weekly CIP', 'SOP-FIL-CIP', 60, 'MC-FIL-01', 'weekly', 1, []],
  ]) {
    const plan = await step(`plan ${c}`, () =>
      ensure('PM plan', `${MT}/preventive-plans`, c, {
        site_id: plant.id,
        code: c,
        name,
        work_order_type_id: pmType.id,
        procedure_id: procs[proc]?.id ?? null,
        estimated_minutes: minutes,
        requires_shutdown: true,
        planned_downtime_minutes: minutes,
        parts: parts.filter(([, q]) => Number(q) > 0).map(([item, quantity]) => ({ item_id: items[item].id, quantity })),
      }),
    );
    if (!plan || !machinesByCode[machine]) continue;
    const detail = await call('GET', `${MT}/preventive-plans/${plan.id}`);
    if (!(detail.schedules ?? []).length) {
      await step(`schedule ${c}`, () =>
        eventually(
          () =>
            call('POST', `${MT}/preventive-plans/${plan.id}/schedules`, {
              machine_id: machinesByCode[machine].id,
              trigger_type: 'calendar',
              frequency: freq,
              interval_count: interval,
              start_on: date(freq === 'weekly' ? -3 : -20),
              lead_days: 7,
              tolerance_after_days: 3,
              last_completed_on: date(freq === 'weekly' ? -10 : -40),
            }, detail.version),
          'machine projection',
        ),
      );
    }
    await step(`activate ${c}`, async () => advance(`${MT}/preventive-plans`, await call('GET', `${MT}/preventive-plans/${plan.id}`), ['activate']));
  }
  // Generate work orders for due occurrences.
  for (const s of await list(`${MT}/schedules`)) {
    if (s.status && s.status !== 'active') continue;
    await step(`generate ${s.id}`, () => call('POST', `${MT}/schedules/${s.id}/generate`, {}, s.version).catch((e) => (e.status === 409 || e.status === 422 ? null : Promise.reject(e))));
  }

  console.log('\nCorrective work orders');
  const existingWos = await list(`${MT}/work-orders`);
  const corrective = type('corrective');
  const breakdownType = type('breakdown') ?? corrective;
  const inspection = type('inspection') ?? corrective;
  const woDefs = [
    // title, machine, type, priority, actions, parts, tasks
    ['Replace filler nozzle seals (nozzles 3-6)', 'MC-FIL-01', corrective, 2, ['submit', 'plan', 'schedule', 'start'], [['PK-CAP-38', '0']], ['Drain and isolate filler', 'Replace seals on nozzles 3-6', 'Leak test with water']],
    ['Oven zone 2 thermocouple drift', 'MC-OVN-01', corrective, 2, ['submit', 'plan', 'schedule'], [], ['Compare TC against reference probe', 'Replace thermocouple if > 3 °C drift']],
    ['Mixer 2 bowl guard interlock intermittent', 'MC-MIX-02', breakdownType, 1, ['submit', 'plan', 'schedule', 'start', 'complete', 'close'], [], ['Inspect interlock switch and wiring']],
    ['Labeller glue roller worn', 'MC-PCK-02', corrective, 3, ['submit'], [], []],
    ['Kettle 2 steam trap inspection', 'MC-KET-02', inspection, 3, ['submit', 'plan'], [], ['Test steam trap with ultrasonic probe']],
    ['Compressor oil leak at cooler', 'MC-CMP-01', corrective, 2, ['submit', 'plan', 'schedule', 'start', 'await_parts'], [], ['Locate leak', 'Replace cooler O-ring']],
    ['Flow wrapper end-seal jaw alignment', 'MC-PCK-01', corrective, 3, [], [], []],
    // Corrective (CM) work orders need approval by someone other than the requester; these
    // types do not, so they can be taken through to in-progress here.
    ['Filler capper torque head slipping', 'MC-FIL-01', breakdownType, 2, ['submit', 'plan', 'schedule', 'start'], [], ['Isolate capper', 'Replace torque clutch pads', 'Verify cap torque 18-22 in-lb']],
    ['Oven burner 3 ignition fault', 'MC-OVN-01', breakdownType, 1, ['submit', 'plan', 'schedule', 'start', 'await_parts'], [], ['Check ignition electrode gap', 'Replace flame rod']],
    ['Kettle 1 temperature probe calibration', 'MC-KET-01', type('calibration'), 3, ['submit', 'plan', 'schedule', 'start'], [], ['Compare probe against reference at 90 °C']],
  ];
  const wos = {};
  for (const [title, machine, t, prio, actions, , tasks] of woDefs) {
    const have = existingWos.find((w) => w.title === title);
    if (have) {
      wos[title] = have;
      console.log(`  = work order ${have.wo_number}`);
      continue;
    }
    const m = machinesByCode[machine];
    if (!m || !t) continue;
    const wo = await step(`work order ${title}`, () =>
      eventually(
        () =>
          call('POST', `${MT}/work-orders`, {
            site_id: plant.id,
            machine_id: m.id,
            work_order_type_id: t.id,
            title,
            description: title,
            priority: prio,
            planned_start_at: day(actions.includes('start') ? -2 : 2, 9),
            planned_end_at: day(actions.includes('start') ? -2 : 2, 13),
            estimated_minutes: 240,
            team_id: (machine === 'MC-OVN-01' || machine === 'MC-MIX-02' ? teams.ELEC : teams.MECH)?.id ?? null,
            required_skills: skills['SK-MECH'] ? [{ skill_id: skills['SK-MECH'].id, min_level_rank: 2 }] : [],
            tasks: tasks.map((instruction) => ({ instruction, estimated_minutes: 30 })),
          }),
        'machine projection',
      ),
    );
    if (!wo) continue;
    console.log(`  + work order ${wo.wo_number} ${title}`);
    // Complete needs mandatory tasks done and failure codes.
    let cur = wo;
    for (const a of actions) {
      if (a === 'complete') {
        const d = await call('GET', `${MT}/work-orders/${cur.id}`);
        for (const task of d.tasks ?? []) {
          await step('record task', () => call('POST', `${MT}/work-order-tasks/${task.id}/record`, { status: 'done', result: 'pass' }, task.version));
        }
        cur = await call('GET', `${MT}/work-orders/${cur.id}`);
      }
      const body =
        a === 'complete'
          ? { completion_notes: 'Interlock switch replaced; tested OK.', problem_code_id: code('problem')?.id, cause_code_id: code('cause')?.id, remedy_code_id: code('remedy')?.id }
          : a === 'start'
            ? { at: day(-2, 9) }
            : a === 'schedule' || a === 'plan'
              ? { planned_start_at: cur.planned_start_at, planned_end_at: cur.planned_end_at }
              : {};
      const next = await step(`${a} ${wo.wo_number}`, () => call('POST', `${MT}/work-orders/${cur.id}/${a.replace('_', '-')}`, body, cur.version));
      if (!next) break;
      cur = next;
    }
    wos[title] = cur;
    if (actions.includes('start')) {
      await step(`labor ${wo.wo_number}`, () =>
        call('POST', `${MT}/work-orders/${cur.id}/labor`, { employee_id: emps[title.startsWith('Oven') ? 'E-1011' : 'E-1010'].id, work_date: date(-2), minutes: 150, notes: 'Diagnosis and repair' }),
      );
      await step(`cost ${wo.wo_number}`, () =>
        call('POST', `${MT}/work-orders/${cur.id}/costs`, { category: 'consumables', description: 'Seals, cleaner, rags', amount: '8500', incurred_on: date(-2) }),
      );
      await step(`comment ${wo.wo_number}`, () => call('POST', `${MT}/work-orders/${cur.id}/comments`, { body: 'Parts on site; work started after line stop.' }));
      await step(`finding ${wo.wo_number}`, () =>
        call('POST', `${MT}/work-orders/${cur.id}/findings`, { finding_type: 'observation', description: 'Wear consistent with running hours; no abnormal damage', severity: 'low' }),
      );
    }
  }

  console.log('\nTechnician assignments (via workforce)');
  const assignmentsHave = await list(`${MT}/assignments`);
  if (assignmentsHave.length) console.log(`  = ${assignmentsHave.length} assignments exist`);
  else {
    for (const [title, emp, offset] of [
      ['Filler capper torque head slipping', 'E-1010', 3],
      ['Oven burner 3 ignition fault', 'E-1011', 3],
      ['Kettle 1 temperature probe calibration', 'E-1011', 4],
      ['Kettle 2 steam trap inspection', 'E-1010', 4],
    ]) {
      const wo = wos[title];
      if (!wo || !emps[emp]) continue;
      const m = machinesByCode[woDefs.find((d) => d[0] === title)[1]];
      await step(`assign ${wo.wo_number}`, () =>
        call('POST', `${WF}/task-assignments`, {
          site_id: plant.id,
          employee_id: emps[emp].id,
          task_source: 'maintenance',
          external_reference: wo.id,
          machine_id: m.id,
          planned_start_at: day(offset, title.startsWith('Kettle 1') || title.startsWith('Filler') ? 8 : 13),
          planned_end_at: day(offset, title.startsWith('Kettle 1') || title.startsWith('Filler') ? 12 : 17),
          override_reason: 'Demo data',
        }),
      );
    }
  }

  console.log('\nDefects, downtime & RCA');
  await whenEmpty('defects', `${MT}/defects`, async () => {
    for (const [machine, title, severity, impact, cause] of [
      ['MC-OVN-01', 'Belt tracking drifts to the left', 'medium', 'none', 'Worn tracking roller'],
      ['MC-PCK-01', 'Intermittent film misfeed', 'low', 'reduced_capacity', null],
      ['MC-KET-01', 'Agitator gearbox noise', 'high', 'quality_risk', 'Bearing wear'],
      ['MC-CMP-01', 'Drain valve leaking', 'low', 'none', null],
    ]) {
      await step(`defect ${title}`, () =>
        call('POST', `${MT}/defects`, {
          site_id: plant.id,
          machine_id: machinesByCode[machine].id,
          title,
          severity,
          operational_impact: impact,
          suspected_cause: cause,
          detected_at: day(-3, 11),
          source: 'operator',
        }),
      );
    }
  });
  await whenEmpty('downtime events', `${MT}/downtime-events`, async () => {
    for (const [machine, planned, category, phase, from, hours, reason] of [
      ['MC-OVN-01', false, 'breakdown', 'repair', -6, 3, 'Burner ignition failure'],
      ['MC-FIL-01', false, 'corrective', 'repair', -2, 2, 'Nozzle seal replacement'],
      ['MC-KET-02', true, 'preventive', 'planned_maintenance', -4, 4, 'Steam valve service'],
      ['MC-MIX-02', false, 'breakdown', 'diagnosis', -1, 1.5, 'Bowl guard interlock'],
      ['MC-PCK-02', true, 'inspection', 'inspection_testing', -5, 1, 'Monthly safety inspection'],
    ]) {
      const start = new Date(day(from, 9));
      await step(`downtime ${machine}`, () =>
        call('POST', `${MT}/downtime-events`, {
          site_id: plant.id,
          machine_id: machinesByCode[machine].id,
          is_planned: planned,
          event_category: category,
          phase,
          started_at: start.toISOString(),
          ended_at: new Date(start.getTime() + hours * 3600e3).toISOString(),
          reason,
        }),
      );
    }
  });
  await step('rca', async () => {
    const breakdowns = await list(`${MT}/breakdowns`);
    const b = breakdowns[0];
    if (!b) return;
    const d = await call('GET', `${MT}/breakdowns/${b.id}`);
    if ((d.analyses ?? []).length) return;
    await call('POST', `${MT}/rca`, {
      breakdown_id: b.id,
      method: 'five_whys',
      problem_statement: `${b.title}: recurring stop`,
      root_cause: 'Preventive check interval too long for current duty cycle',
      contributing_factors: 'Higher line speed since Q3',
      cause_code_id: code('cause')?.id ?? null,
    });
    console.log('  + RCA');
  });
}

// =============================================================================================
// Inventory (runs before procurement: receipts need put-away locations)
// =============================================================================================
const INV = '/api/v1/inventory';
const stores = {}; // warehouse code → { warehouse, locations: { code → location } }

async function loadStores() {
  for (const w of await list(`${INV}/warehouses`)) {
    if (!['RM-MAIN', 'PK-MAIN', 'FG-MAIN', 'SP-MAIN', 'QUAR', 'DC-FG'].includes(w.code)) continue;
    stores[w.code] = { warehouse: w, locations: byCode(await list(`${INV}/warehouses/${w.id}/locations`)) };
  }
}

if (want('inventory') || want('procurement')) {
  console.log('\nInventory: spare-part items');
  for (const [c, name, tracking, description] of [
    ['SP-SEAL-KIT', 'Filler nozzle seal kit (6 nozzles)', 'none', 'Serac H-12 nozzle seals'],
    ['SP-BRG-6205', 'Bearing 6205-2RS', 'none', null],
    ['SP-TC-K300', 'Thermocouple type K, 300 mm', 'serial', 'Oven zone probe'],
    ['SP-FLAMEROD', 'Burner flame rod', 'serial', null],
    ['SP-VBELT-B52', 'V-belt B52', 'none', null],
    ['CN-FOODLUBE', 'Food-grade lubricant H1, 400 g', 'lot', 'NSF H1'],
  ]) {
    items[c] ??= await ensure('item', '/api/v1/items', c, {
      code: c,
      name,
      item_type: c.startsWith('CN-') ? 'consumable' : 'spare',
      base_uom: 'EA',
      tracking,
      procurement: 'buy',
      description,
    }, { listPath: `/api/v1/items?q=${encodeURIComponent(c)}` });
    if (items[c].status === 'draft') items[c] = await step(`activate ${c}`, () => advance('/api/v1/items', items[c], ['activate'])) ?? items[c];
  }

  console.log('\nWarehouses & locations');
  await loadStores();
  for (const [c, name, type, site, locs] of [
    ['RM-MAIN', 'Raw material store', 'raw_material', plant, [['A', 'Ambient dry goods', 'zone', null], ['C', 'Chiller 0-4 °C', 'zone', 'Chilled 0-4 °C'], ['A-01', 'Rack A-01', 'rack', 'A'], ['A-02', 'Rack A-02', 'rack', 'A']]],
    ['PK-MAIN', 'Packaging store', 'general', plant, [['P', 'Packaging hall', 'zone', null], ['P-01', 'Rack P-01', 'rack', 'P']]],
    ['FG-MAIN', 'Finished goods store', 'finished_goods', plant, [['F', 'FG dispatch bay', 'zone', null]]],
    ['SP-MAIN', 'Engineering spares store', 'spare_parts', plant, [['S', 'Spares cage', 'zone', null], ['S-B1', 'Bin S-B1', 'bin', 'S']]],
    ['QUAR', 'Quarantine area', 'quarantine', plant, [['Q', 'Quarantine cage', 'zone', null]]],
    ['DC-FG', 'Biyagama DC - finished goods', 'finished_goods', warehouseSite ?? plant, [['D', 'Pallet racking', 'zone', null]]],
  ]) {
    let w = stores[c]?.warehouse;
    if (!w) {
      w = await step(`warehouse ${c}`, () => eventually(() => call('POST', `${INV}/warehouses`, { site_id: site.id, code: c, name, warehouse_type: type }), 'site projection'));
      if (!w) continue;
      console.log(`  + warehouse ${c}`);
    }
    stores[c] = { warehouse: w, locations: stores[c]?.locations ?? {} };
    for (const [lc, lname, ltype, extra] of locs) {
      if (stores[c].locations[lc]) continue;
      const parent = ltype === 'zone' ? null : stores[c].locations[extra]?.id ?? null;
      const l = await step(`location ${c}/${lc}`, () =>
        call('POST', `${INV}/warehouses/${w.id}/locations`, {
          parent_id: parent,
          location_type: ltype,
          code: lc,
          name: lname,
          storage_conditions: ltype === 'zone' ? extra : null,
        }),
      );
      if (l) stores[c].locations[lc] = l;
    }
  }
}

/** The put-away location for an item: chilled, packaging, spares, finished goods or ambient. */
function storeFor(code) {
  const pick = (w, l) => stores[w]?.locations[l] ?? Object.values(stores[w]?.locations ?? {})[0];
  if (code === 'RM-BUTTER') return pick('RM-MAIN', 'C');
  if (code.startsWith('RM-')) return pick('RM-MAIN', 'A-01');
  if (code.startsWith('PK-')) return pick('PK-MAIN', 'P-01');
  if (code.startsWith('SP-') || code.startsWith('CN-')) return pick('SP-MAIN', 'S-B1');
  return pick('FG-MAIN', 'F');
}

if (want('inventory')) {
  console.log('\nUnits of measure');
  if (!(await list(`${INV}/uoms`)).length) await step('uoms', () => call('POST', `${INV}/uoms/seed-defaults`, {}));
  const uoms = byCode(await list(`${INV}/uoms`));
  for (const [c, name, dim] of [['BAG', 'Bag', 'count'], ['CTN', 'Carton', 'count'], ['DRM', 'Drum', 'count']]) {
    if (!uoms[c]) await step(`uom ${c}`, () => call('POST', `${INV}/uoms`, { code: c, name, dimension: dim, decimals: 0 }));
  }
  await whenEmpty('UoM conversions', `${INV}/uom-conversions`, async () => {
    for (const [item, from, to, factor] of [
      ['RM-FLOUR', 'BAG', 'KG', '50'],
      ['RM-SUGAR', 'BAG', 'KG', '50'],
      ['RM-MILKPWD', 'BAG', 'KG', '25'],
      ['RM-TOMPASTE', 'DRM', 'KG', '220'],
      ['FG-BISC-200', 'CTN', 'EA', '24'],
      ['FG-TSAUCE-400', 'CTN', 'EA', '24'],
      ['FG-CSAUCE-400', 'CTN', 'EA', '24'],
    ]) {
      await step(`conversion ${item}`, () => call('POST', `${INV}/uom-conversions`, { item_id: items[item].id, from_uom: from, to_uom: to, factor }));
    }
  });

  console.log('\nOpening stock (receipts into the new stores)');
  const movements = await list(`${INV}/movements`);
  if (movements.some((m) => m.reference_number === 'OPENING-HMFM')) console.log('  = opening stock exists');
  else {
    const lines = [
      ['RM-FLOUR', 3200, '0.60', 120], ['RM-SUGAR', 1800, '0.93', 600], ['RM-BUTTER', 240, '7.70', 60], ['RM-MILKPWD', 300, '4.10', 300],
      ['RM-SALT', 450, '0.28', 900], ['RM-TOMPASTE', 2640, '1.32', 400], ['RM-VINEGAR', 900, '0.68', 600], ['RM-CHILI', 60, '2.05', 200],
      ['RM-SPICE', 140, '5.40', 300], ['PK-BISC-WRAP', 42000, '0.02', null], ['PK-CARTON-24', 3500, '0.37', null], ['PK-BOTTLE-400', 15000, '0.084', null],
      ['PK-CAP-38', 18000, '0.021', null], ['PK-LBL-TS400', 22000, '0.015', null], ['PK-LBL-CS400', 9000, '0.015', null],
      ['SP-SEAL-KIT', 4, '65', null], ['SP-BRG-6205', 12, '4.5', null], ['SP-VBELT-B52', 6, '11', null], ['CN-FOODLUBE', 10, '14', 700],
    ];
    await step('opening stock', () =>
      call('POST', `${INV}/movements`, {
        site_id: plant.id,
        movement_type: 'purchase_receipt',
        reference_type: 'internal',
        reference_number: 'OPENING-HMFM',
        occurred_at: day(-12, 9),
        reason: 'Opening balances for the new stores',
        lines: lines.map(([item, qty, cost, shelf], i) => ({
          item_id: items[item].id,
          quantity: String(qty),
          to_location_id: storeFor(item).id,
          unit_cost: cost,
          ...(items[item].tracking === 'lot'
            ? { lot_number: `OPN-${item.split('-')[1]}-${String(i + 1).padStart(2, '0')}`, lot: { manufactured_on: date(-30), expires_on: shelf ? date(shelf - 30) : null } }
            : {}),
        })),
      }),
    );
    await step('serialised spares', () =>
      call('POST', `${INV}/movements`, {
        site_id: plant.id,
        movement_type: 'purchase_receipt',
        reference_type: 'internal',
        reference_number: 'OPENING-HMFM-SN',
        occurred_at: day(-12, 10),
        lines: [
          { item_id: items['SP-TC-K300'].id, quantity: '3', to_location_id: storeFor('SP-TC-K300').id, unit_cost: '42', serial_numbers: ['TCK-24-0101', 'TCK-24-0102', 'TCK-24-0103'] },
          { item_id: items['SP-FLAMEROD'].id, quantity: '2', to_location_id: storeFor('SP-FLAMEROD').id, unit_cost: '58', serial_numbers: ['FR-7781', 'FR-7782'] },
        ],
      }),
    );
    console.log('  + opening stock & serialised spares');
    await step('issue seal kit', () =>
      call('POST', `${INV}/movements`, {
        site_id: plant.id,
        movement_type: 'material_issue',
        reference_type: 'maintenance_work_order',
        reference_number: 'MWO-000013',
        occurred_at: day(-2, 10),
        reason: 'Seal kit for filler repair',
        lines: [{ item_id: items['SP-SEAL-KIT'].id, quantity: '1', from_location_id: storeFor('SP-SEAL-KIT').id }],
      }),
    );
    await step('scrap', () =>
      call('POST', `${INV}/movements`, {
        site_id: plant.id,
        movement_type: 'scrap',
        reference_type: 'internal',
        occurred_at: day(-1, 15),
        reason: 'Torn cartons (forklift damage)',
        lines: [{ item_id: items['PK-CARTON-24'].id, quantity: '40', from_location_id: storeFor('PK-CARTON-24').id, reason_code: 'damaged' }],
      }),
    );
    await step('bin transfer', () =>
      call('POST', `${INV}/movements`, {
        site_id: plant.id,
        movement_type: 'bin_transfer',
        reference_type: 'internal',
        occurred_at: day(-1, 11),
        reason: 'Consolidate rack A-01',
        lines: [{ item_id: items['RM-SALT'].id, quantity: '150', from_location_id: storeFor('RM-SALT').id, to_location_id: stores['RM-MAIN'].locations['A-02'].id, lot_number: 'OPN-SALT-05' }],
      }),
    );
  }

  console.log('\nStock policies (reorder points)');
  for (const [item, min, max, rop, roq, safety, lead] of [
    ['RM-FLOUR', 1000, 6000, 2000, 3000, 500, 7], ['RM-SUGAR', 500, 3000, 900, 1500, 300, 5], ['RM-BUTTER', 200, 900, 300, 500, 100, 4],
    ['RM-TOMPASTE', 1500, 8000, 3000, 4400, 1000, 21], ['RM-CHILI', 100, 600, 200, 400, 80, 21], ['PK-BOTTLE-400', 10000, 60000, 20000, 30000, 5000, 14],
    ['PK-CAP-38', 10000, 60000, 20000, 30000, 5000, 14], ['SP-SEAL-KIT', 2, 8, 3, 4, 1, 30], ['SP-TC-K300', 1, 4, 2, 2, 1, 21],
  ]) {
    const current = (await list(`${INV}/items/${items[item].id}/stock-policies`).catch(() => [])).find((p) => p.site_id === plant.id);
    if (current?.reorder_point) continue;
    await step(`stock policy ${item}`, () =>
      call('PUT', `${INV}/items/${items[item].id}/stock-policies/${plant.id}`, {
        min_quantity: String(min), max_quantity: String(max), reorder_point: String(rop), reorder_quantity: String(roq), safety_stock: String(safety), lead_time_days: lead,
        default_warehouse_id: storeFor(item) ? Object.values(stores).find((s) => Object.values(s.locations).some((l) => l.id === storeFor(item).id))?.warehouse.id ?? null : null,
      }, current?.version ?? 0),
    );
  }

  console.log('\nReservations & adjustments');
  const resv = await list(`${INV}/reservations`);
  if (!resv.some((r) => r.reference_number === 'MWO-000014')) {
    await step('reservation for maintenance', () =>
      call('POST', `${INV}/reservations`, {
        site_id: plant.id,
        reference_type: 'maintenance_work_order',
        reference_number: 'MWO-000014',
        machine_id: (Object.values(machines).find((m) => m.machine_code === 'MC-OVN-01') ?? {}).id ?? null,
        priority: 1,
        required_date: date(1),
        lines: [{ item_id: items['SP-FLAMEROD'].id, quantity: '1' }],
      }),
    );
    for (const o of orders.filter((x) => ['released', 'planned', 'confirmed'].includes(x.status)).slice(0, 2)) {
      await step(`reservation ${o.order_number}`, () =>
        call('POST', `${INV}/reservations`, {
          site_id: plant.id,
          reference_type: 'production_order',
          reference_id: o.id,
          reference_number: o.order_number,
          production_order_id: o.id,
          required_date: (o.planned_start_at ?? day(1)).slice(0, 10),
          lines: o.item_id === items['FG-BISC-200'].id || o.item_id === items['SF-DOUGH'].id
            ? [{ item_id: items['RM-FLOUR'].id, quantity: '580' }, { item_id: items['RM-SUGAR'].id, quantity: '180' }]
            : [{ item_id: items['RM-TOMPASTE'].id, quantity: '840' }, { item_id: items['RM-SPICE'].id, quantity: '30' }],
        }),
      );
    }
  }
  const adjs = await list(`${INV}/adjustments`);
  if (!adjs.some((a) => a.notes === 'Monthly cycle count - rack A-01')) {
    await step('cycle count', async () => {
      let a = await call('POST', `${INV}/adjustments`, {
        site_id: plant.id,
        adjustment_type: 'delta',
        reason_code: 'physical_count',
        warehouse_id: stores['RM-MAIN'].warehouse.id,
        notes: 'Monthly cycle count - rack A-01',
        lines: [{ item_id: items['RM-SUGAR'].id, location_id: storeFor('RM-SUGAR').id, lot_number: 'OPN-SUGAR-02', quantity_delta: '-12', notes: 'Torn bag' }],
      });
      a = await call('POST', `${INV}/adjustments/${a.id}/submit`, {}, a.version);
      console.log(`  + adjustment ${a.adjustment_number ?? a.id}: ${a.status}`);
    });
  }
}

// =============================================================================================
// Procurement
// =============================================================================================
const PR = '/api/v1/procurement';

/** Approve every pending procurement approval for a subject (levels in turn). */
async function approveProcurement(subjectId, what) {
  for (let level = 0; level < 4; level++) {
    const pending = (await list(`${PR}/approvals?status=pending`)).filter((a) => a.subject_id === subjectId);
    if (!pending.length) return;
    for (const a of pending) {
      await call('POST', `${PR}/approvals/${a.id}/approve`, { comments: `Approved (${what})` }, a.version);
    }
  }
}

if (want('procurement')) {
  const policy = await call('GET', `${PR}/policy`);
  const sod = { sod_requester_cannot_approve: policy.sod_requester_cannot_approve, sod_buyer_cannot_approve: policy.sod_buyer_cannot_approve };
  // The demo organization has one working user: lift segregation of duties while seeding
  // approvals, and put the policy back afterwards.
  const { version: _v, updated_at: _u, ...policyBody } = policy;
  const relaxed = await call('PUT', `${PR}/policy`, { ...policyBody, sod_requester_cannot_approve: false, sod_buyer_cannot_approve: false }, policy.version ?? 0);
  try {
    await seedProcurement();
  } finally {
    const now = await call('GET', `${PR}/policy`);
    const { version: _v2, updated_at: _u2, ...nowBody } = now;
    await call('PUT', `${PR}/policy`, { ...nowBody, ...sod }, now.version ?? relaxed.version);
    console.log('  (procurement segregation-of-duties policy restored)');
  }
}

async function seedProcurement() {
  const emps = byCode(await list(`${WF}/employees`), 'employee_number');
  console.log('\nProcurement configuration');
  if (!(await list(`${PR}/terms`)).length) await step('seed config', () => call('POST', `${PR}/config/seed`, {}));
  const cats = {};
  for (const [c, name, types] of [
    ['RAW-FOOD', 'Food raw materials', ['raw']],
    ['PACKAGING', 'Packaging materials', ['packaging']],
    ['SPARES', 'Engineering spares', ['spare', 'consumable']],
    ['SERVICES', 'Services & contractors', []],
  ]) {
    cats[c] = await ensure('category', `${PR}/categories`, c, { code: c, name, item_types: types });
  }
  const terms = await list(`${PR}/terms`);
  const payTerm = terms.find((t) => t.term_type === 'payment' && (t.net_days ?? 0) >= 30) ?? terms.find((t) => t.term_type === 'payment');
  const delTerm = terms.find((t) => t.term_type === 'delivery');
  for (const [c, name, rate] of [['VAT18', 'VAT 18%', '18'], ['SSCL', 'SSCL 2.5%', '2.5'], ['ZERO', 'Zero rated', '0']]) {
    await ensure('tax code', `${PR}/tax-codes`, c, { code: c, name, rate_percent: rate });
  }
  const taxes = byCode(await list(`${PR}/tax-codes`));
  await whenEmpty('exchange rates', `${PR}/exchange-rates`, async () => {
    for (const [cur, rate] of [['LKR', '0.00334'], ['EUR', '1.08'], ['INR', '0.012'], ['GBP', '1.27']]) {
      await step(`rate ${cur}`, () => call('POST', `${PR}/exchange-rates`, { currency_code: cur, rate_to_base: rate, valid_from: '2026-01-01', source: 'Central Bank of Sri Lanka' }));
    }
  });
  for (const [c, name, subject, min, max, levels] of [
    ['REQ-STD', 'Requisitions up to 25k', 'requisition', '0', '25000', 1],
    ['REQ-HIGH', 'Requisitions above 25k', 'requisition', '25000', null, 2],
    ['PO-STD', 'Purchase orders up to 50k', 'purchase_order', '0', '50000', 1],
    ['PO-HIGH', 'Purchase orders above 50k', 'purchase_order', '50000', null, 2],
    ['SUP-NEW', 'New supplier approval', 'supplier', '0', null, 1],
  ]) {
    await ensure('approval rule', `${PR}/approval-rules`, c, { code: c, name, subject_type: subject, min_amount: min, max_amount: max, required_levels: levels });
  }
  await whenEmpty('approval authorities', `${PR}/approval-authorities`, () =>
    step('authority', () =>
      call('POST', `${PR}/approval-authorities`, {
        user_id: USER_ID,
        subject_types: ['requisition', 'supplier', 'sourcing_decision', 'purchase_order', 'po_amendment', 'po_cancellation'],
        max_amount: '1000000',
        notes: 'Plant manager',
      }),
    ),
  );
  const other = members.find((m) => m.user_id !== USER_ID && m.status === 'active');
  if (other) {
    await whenEmpty('delegations', `${PR}/delegations`, () =>
      step('delegation', () =>
        call('POST', `${PR}/delegations`, {
          delegate_user_id: other.user_id,
          subject_types: ['requisition'],
          valid_from: day(10, 0),
          valid_to: day(24, 0),
          reason: 'Annual leave cover',
        }),
      ),
    );
  }

  console.log('\nSuppliers');
  const suppliers = {};
  const haveSup = byCode(await list(`${PR}/suppliers`));
  for (const [c, legal, country, cur, risk, cat, contact, email, phone, city, catalog] of [
    ['SUP-PRIMA', 'Prima Ceylon (Pvt) Ltd', 'LK', 'LKR', 'low', 'RAW-FOOD', 'Ajith Mendis', 'sales@prima.example', '+94 11 245 1000', 'Colombo 02',
      [['RM-FLOUR', 'PR-WF550-50', 'KG', '0.62', 7, true]]],
    ['SUP-LANKASUGAR', 'Lanka Sugar Company Ltd', 'LK', 'LKR', 'low', 'RAW-FOOD', 'Nirosha Peiris', 'orders@lankasugar.example', '+94 11 230 2200', 'Colombo 03',
      [['RM-SUGAR', 'LS-WHT-50', 'KG', '0.95', 5, true], ['RM-SALT', 'LS-SALT-25', 'KG', '0.30', 5, false]]],
    ['SUP-HIGHLAND', 'Highland Milk Foods (Pvt) Ltd', 'LK', 'LKR', 'medium', 'RAW-FOOD', 'Ravi Kumar', 'b2b@highland.example', '+94 11 270 3300', 'Kotte',
      [['RM-BUTTER', 'HL-BTR-25', 'KG', '7.80', 4, true], ['RM-MILKPWD', 'HL-FCMP-25', 'KG', '4.20', 7, true]]],
    ['SUP-AGROTOM', 'Agro Tomato Exports Pvt Ltd', 'IN', 'INR', 'medium', 'RAW-FOOD', 'Prakash Rao', 'export@agrotom.example', '+91 80 4000 1234', 'Bengaluru',
      [['RM-TOMPASTE', 'AT-TP2830-220', 'KG', '1.35', 21, true], ['RM-CHILI', 'AT-RCP-20', 'KG', '2.10', 21, true]]],
    ['SUP-PACKWELL', 'Packwell Lanka (Pvt) Ltd', 'LK', 'LKR', 'low', 'PACKAGING', 'Dinesh Wijesekara', 'sales@packwell.example', '+94 11 290 4400', 'Kelaniya',
      [['PK-BISC-WRAP', 'PW-FW200', 'EA', '0.021', 14, true], ['PK-CARTON-24', 'PW-SC24', 'EA', '0.38', 10, true], ['PK-LBL-TS400', 'PW-LBL-TS', 'EA', '0.015', 10, true], ['PK-LBL-CS400', 'PW-LBL-CS', 'EA', '0.015', 10, true]]],
    ['SUP-POLYPET', 'Polypet Containers Ltd', 'LK', 'LKR', 'medium', 'PACKAGING', 'Chathura Abeysekera', 'sales@polypet.example', '+94 33 222 5500', 'Gampaha',
      [['PK-BOTTLE-400', 'PP-400R', 'EA', '0.085', 14, true], ['PK-CAP-38', 'PP-FC38', 'EA', '0.022', 14, true], ['PK-CARTON-24', 'PP-SC24', 'EA', '0.41', 14, false]]],
    ['SUP-SPICEISLE', 'Spice Isle Traders', 'LK', 'LKR', 'high', 'RAW-FOOD', 'Fathima Rizvi', 'info@spiceisle.example', '+94 81 220 6600', 'Kandy',
      [['RM-SPICE', 'SI-SAUCEMIX', 'KG', '5.50', 10, true], ['RM-VINEGAR', 'SI-VIN5', 'L', '0.70', 7, true]]],
    ['SUP-ENGSERV', 'Lanka Engineering Services', 'LK', 'LKR', 'medium', 'SERVICES', 'Suresh Nanayakkara', 'service@les.example', '+94 11 280 7700', 'Wattala', []],
  ]) {
    let s = haveSup[c];
    if (s) {
      console.log(`  = supplier ${c}`);
    } else {
      s = await step(`supplier ${c}`, () =>
        call('POST', `${PR}/suppliers`, {
          code: c,
          legal_name: legal,
          trading_name: legal.replace(/ \(Pvt\)| Pvt| Ltd| Company/g, ''),
          registration_number: `PV-${c.slice(4)}`,
          tax_id: `${country}-VAT-${c.slice(4)}`,
          email,
          phone,
          country_code: country,
          risk_level: risk,
          currency_code: cur,
          currencies: [cur, 'USD'],
          payment_term_id: payTerm?.id ?? null,
          delivery_term_id: delTerm?.id ?? null,
          standard_lead_time_days: catalog[0]?.[4] ?? 7,
          category_ids: [cats[cat].id],
        }),
      );
      if (!s) continue;
      console.log(`  + supplier ${c}`);
      await step(`contact ${c}`, () => call('POST', `${PR}/suppliers/${s.id}/contacts`, { name: contact, job_title: 'Key account manager', email, phone, is_primary: true, roles: ['sales', 'accounts'] }));
      await step(`address ${c}`, () => call('POST', `${PR}/suppliers/${s.id}/addresses`, { address_type: 'registered', line1: '12, Main Street', city, country_code: country, is_primary: true }));
      if (cat === 'RAW-FOOD') {
        await step(`cert ${c}`, () =>
          call('POST', `${PR}/suppliers/${s.id}/certifications`, { cert_type: 'food_safety', name: 'FSSC 22000', certificate_number: `FS-${c.slice(4)}-2025`, issuer: 'SGS', issued_on: '2025-03-01', expires_on: c === 'SUP-SPICEISLE' ? date(20) : '2028-02-28' }),
        );
      }
      for (const [item, code, uom, price, lead, pref] of catalog) {
        await step(`supplier item ${c} ${item}`, () =>
          call('POST', `${PR}/suppliers/${s.id}/items`, { item_id: items[item].id, supplier_item_code: code, uom, unit_price: price, currency_code: 'USD', lead_time_days: lead, is_preferred: pref, price_valid_from: '2026-01-01' }),
        );
      }
    }
    // Qualify, approve, activate (prospect → active). Spice Isle stays under evaluation.
    const target = c === 'SUP-SPICEISLE' ? 'under_evaluation' : 'active';
    await step(`qualify ${c}`, async () => {
      let cur = await call('GET', `${PR}/suppliers/${s.id}`);
      if (cur.status === target || cur.status === 'active') return;
      if (cur.status === 'prospect') cur = await call('POST', `${PR}/suppliers/${s.id}/start-evaluation`, {}, cur.version);
      if (target === 'under_evaluation') return;
      if (cur.status === 'under_evaluation') {
        await call('POST', `${PR}/suppliers/${s.id}/qualifications`, { qualification_type: 'initial', score: 82, result: 'qualified', valid_until: '2028-12-31', notes: 'Site audit passed' });
        cur = await call('GET', `${PR}/suppliers/${s.id}`);
        cur = await call('POST', `${PR}/suppliers/${s.id}/submit`, {}, cur.version);
      }
      await approveProcurement(s.id, 'supplier');
      cur = await call('GET', `${PR}/suppliers/${s.id}`);
      if (cur.allowed_actions?.includes('activate')) cur = await call('POST', `${PR}/suppliers/${s.id}/activate`, {}, cur.version);
      console.log(`    ${c}: ${cur.status}`);
    });
    suppliers[c] = s;
  }
  await whenEmpty('supplier communications', `${PR}/supplier-communications`, async () => {
    for (const [c, channel, dir, subject] of [
      ['SUP-AGROTOM', 'email', 'outbound', 'Q1 tomato paste volume forecast'],
      ['SUP-POLYPET', 'meeting', 'inbound', 'New 400 g bottle lightweighting proposal'],
      ['SUP-SPICEISLE', 'phone', 'outbound', 'Request for FSSC 22000 renewal certificate'],
    ]) {
      if (suppliers[c]) await step(`communication ${c}`, () => call('POST', `${PR}/suppliers/${suppliers[c].id}/communications`, { channel, direction: dir, subject, occurred_at: day(-4, 11) }));
    }
  });

  console.log('\nRequisitions');
  const reqs = await list(`${PR}/requisitions`);
  const reqByTitle = byCode(reqs, 'title');
  for (const [title, prio, needed, lines, submit, approve] of [
    ['Biscuit line raw materials - week 51', 'normal', 7, [['RM-FLOUR', 2000, 'SUP-PRIMA', '0.62'], ['RM-SUGAR', 600, 'SUP-LANKASUGAR', '0.95'], ['RM-BUTTER', 700, 'SUP-HIGHLAND', '7.80']], true, true],
    ['Sauce line raw materials - export lot', 'high', 10, [['RM-TOMPASTE', 4400, 'SUP-AGROTOM', '1.35'], ['RM-SPICE', 150, null, '5.50']], true, true],
    ['Packaging top-up - bottles & caps', 'normal', 14, [['PK-BOTTLE-400', 20000, 'SUP-POLYPET', '0.085'], ['PK-CAP-38', 20000, 'SUP-POLYPET', '0.022']], true, false],
    ['Labels reprint (new nutrition panel)', 'low', 21, [['PK-LBL-TS400', 30000, 'SUP-PACKWELL', '0.015'], ['PK-LBL-CS400', 15000, 'SUP-PACKWELL', '0.015']], false, false],
    ['Urgent chili puree - stock-out risk', 'urgent', 3, [['RM-CHILI', 400, 'SUP-AGROTOM', '2.10']], true, true],
  ]) {
    if (reqByTitle[title]) {
      console.log(`  = requisition ${reqByTitle[title].requisition_number}`);
      continue;
    }
    const r = await step(`requisition ${title}`, () =>
      call('POST', `${PR}/requisitions`, {
        site_id: plant.id,
        title,
        priority: prio,
        department_id: departments.PLAN?.id ?? null,
        requester_employee_id: emps['E-1014']?.id ?? null,
        needed_by: date(needed),
        justification: 'Per material plan',
        currency_code: 'USD',
        lines: lines.map(([item, qty, sup, price]) => ({
          item_id: items[item].id,
          quantity: String(qty),
          uom: items[item].base_uom,
          needed_by: date(needed),
          preferred_supplier_id: sup ? suppliers[sup]?.id ?? null : null,
          estimated_unit_price: price,
          currency_code: 'USD',
        })),
        submit,
      }),
    );
    if (!r) continue;
    console.log(`  + requisition ${r.requisition_number} ${title}`);
    if (approve) await step(`approve ${r.requisition_number}`, () => approveProcurement(r.id, 'requisition'));
  }

  console.log('\nRFQ & sourcing');
  const rfqs = await list(`${PR}/rfqs`);
  const hasRfq = (title) => rfqs.some((r) => r.title === title);
  {
    if (!hasRfq('PET bottles & caps - H1 2027 supply')) await step('rfq bottles', async () => {
      let rfq = await call('POST', `${PR}/rfqs`, {
        site_id: plant.id,
        title: 'PET bottles & caps - H1 2027 supply',
        currency_code: 'USD',
        response_due_at: day(5, 17),
        terms: 'Prices valid 6 months; delivery DAP Ekala',
        lines: [
          { item_id: items['PK-BOTTLE-400'].id, quantity: '120000', uom: 'EA', needed_by: date(30) },
          { item_id: items['PK-CAP-38'].id, quantity: '120000', uom: 'EA', needed_by: date(30) },
        ],
        supplier_ids: [suppliers['SUP-POLYPET'].id, suppliers['SUP-PACKWELL'].id],
      });
      console.log(`  + RFQ ${rfq.rfq_number}`);
      rfq = await call('POST', `${PR}/rfqs/${rfq.id}/send`, {}, rfq.version);
      const lines = rfq.lines ?? (await call('GET', `${PR}/rfqs/${rfq.id}`)).lines;
      for (const [sup, p1, p2, lead] of [['SUP-POLYPET', '0.082', '0.021', 14], ['SUP-PACKWELL', '0.088', '0.020', 21]]) {
        await call('POST', `${PR}/rfqs/${rfq.id}/quotations`, {
          supplier_id: suppliers[sup].id,
          supplier_reference: `Q-${sup.slice(4)}-1201`,
          received_at: day(-1, 10),
          valid_until: date(60),
          currency_code: 'USD',
          lead_time_days: lead,
          lines: [
            { rfq_line_id: lines[0].id, unit_price: p1 },
            { rfq_line_id: lines[1].id, unit_price: p2 },
          ],
        });
      }
      console.log('    2 quotations received');
    });
    if (!hasRfq('Wheat flour annual contract 2027')) await step('rfq flour', async () => {
      const rfq = await call('POST', `${PR}/rfqs`, {
        site_id: plant.id,
        title: 'Wheat flour annual contract 2027',
        currency_code: 'USD',
        response_due_at: day(12, 17),
        lines: [{ item_id: items['RM-FLOUR'].id, quantity: '96000', uom: 'KG', needed_by: date(25) }],
        supplier_ids: [suppliers['SUP-PRIMA'].id],
      });
      console.log(`  + RFQ ${rfq.rfq_number} (draft)`);
    });
  }

  console.log('\nPurchase orders');
  const pos = await list(`${PR}/purchase-orders`);
  {
    const address = { name: plant.name, line1: 'No. 45, Industrial Zone', city: 'Ekala, Ja-Ela', postal_code: '11350', country_code: 'LK' };
    for (const [sup, lines, issue, deliver, receive, notes] of [
      ['SUP-PRIMA', [['RM-FLOUR', 2000, '0.62']], true, true, 'full', 'Week 51 flour'],
      ['SUP-LANKASUGAR', [['RM-SUGAR', 600, '0.95'], ['RM-SALT', 200, '0.30']], true, true, 'partial', null],
      ['SUP-HIGHLAND', [['RM-BUTTER', 700, '7.80'], ['RM-MILKPWD', 150, '4.20']], true, true, null, 'Chilled delivery 0-4 °C'],
      ['SUP-AGROTOM', [['RM-TOMPASTE', 4400, '1.35'], ['RM-CHILI', 400, '2.10']], true, false, null, 'Sea freight, CIF Colombo'],
      ['SUP-POLYPET', [['PK-BOTTLE-400', 20000, '0.085'], ['PK-CAP-38', 20000, '0.022']], false, false, null, 'Awaiting approval'],
      ['SUP-PACKWELL', [['PK-LBL-TS400', 30000, '0.015']], null, false, null, 'Draft'],
    ]) {
      if (pos.some((p) => p.supplier_id === suppliers[sup]?.id || p.supplier?.id === suppliers[sup]?.id)) {
        console.log(`  = PO for ${sup}`);
        continue;
      }
      await step(`po ${sup}`, async () => {
        let po = await call('POST', `${PR}/purchase-orders`, {
          site_id: plant.id,
          supplier_id: suppliers[sup].id,
          department_id: departments.STORES?.id ?? null,
          order_date: date(-6),
          expected_delivery_date: date(sup === 'SUP-AGROTOM' ? 18 : 3),
          currency_code: 'USD',
          payment_term_id: payTerm?.id ?? null,
          delivery_term_id: delTerm?.id ?? null,
          delivery_address: address,
          notes,
          lines: lines.map(([item, qty, price]) => ({
            item_id: items[item].id,
            quantity: String(qty),
            uom: items[item].base_uom,
            unit_price: price,
            tax_code_id: taxes.ZERO?.id ?? null,
            requested_date: date(3),
          })),
          charges: sup === 'SUP-AGROTOM' ? [{ charge_type: 'freight', description: 'Sea freight', amount: '850' }] : [],
        });
        console.log(`  + PO ${po.po_number} ${sup}`);
        if (issue === null) return;
        po = await call('POST', `${PR}/purchase-orders/${po.id}/submit`, {}, po.version);
        if (!issue) return;
        await approveProcurement(po.id, 'purchase order');
        po = await call('GET', `${PR}/purchase-orders/${po.id}`);
        po = await call('POST', `${PR}/purchase-orders/${po.id}/issue`, {}, po.version);
        console.log(`    ${po.po_number}: ${po.status}`);
        if (!deliver) return;
        const delivery = await call('POST', `${PR}/purchase-orders/${po.id}/deliveries`, {
          supplier_reference: `DN-${po.po_number.slice(-4)}`,
          carrier: 'Supplier truck',
          transport_mode: 'road',
          actual_ship_date: date(-1),
          expected_arrival_date: date(0),
          lines: po.lines.map((l) => ({ po_line_id: l.id, quantity: l.quantity })),
        });
        await call('POST', `${PR}/deliveries/${delivery.id}/milestones`, { event_type: 'shipped', occurred_at: day(-1, 9), location: 'Supplier warehouse' });
        if (!receive) return;
        const grn = await call('POST', `${PR}/goods-receipts`, {
          purchase_order_id: po.id,
          delivery_id: delivery.id,
          received_at: day(0, 7),
          received_by_employee_id: emps['E-1013']?.id ?? null,
          delivery_note_number: `DN-${po.po_number.slice(-4)}`,
          lines: po.lines.map((l, i) => {
            const qty = receive === 'partial' && i === 0 ? String(Number(l.quantity) - 50) : String(Number(l.quantity));
            return {
              po_line_id: l.id,
              delivery_note_quantity: l.quantity,
              received_quantity: qty,
              location_id: storeFor(po.lines[i].item_code ?? Object.keys(items).find((k) => items[k].id === l.item_id)).id,
              lot_number: `GRN-${po.po_number.slice(-4)}-${i + 1}`,
              supplier_lot_number: `SL-${2600 + i}`,
              manufactured_on: date(-20),
              expires_on: date(160),
            };
          }),
        });
        console.log(`    + GRN ${grn.receipt_number ?? grn.grn_number ?? grn.id}`);
        if (receive === 'partial') {
          await call('POST', `${PR}/deliveries/${delivery.id}/discrepancies`, { discrepancy_type: 'short_shipment', po_line_id: po.lines[0].id, quantity: '50', description: '1 bag short against delivery note' });
        }
      });
    }
  }

  // Validate and post draft receipts (into inventory), filling in put-away locations.
  for (const r of await list(`${PR}/goods-receipts`)) {
    if (r.status !== 'draft') continue;
    await step(`post ${r.receipt_number}`, async () => {
      let g = await call('GET', `${PR}/goods-receipts/${r.id}`);
      if (g.lines.some((l) => !l.location_id)) {
        g = await call('PUT', `${PR}/goods-receipts/${g.id}/lines`, {
          lines: g.lines.map((l) => ({
            po_line_id: l.po_line_id,
            delivery_note_quantity: l.delivery_note_quantity,
            received_quantity: l.received_quantity,
            rejected_quantity: l.rejected_quantity ?? '0',
            damaged_quantity: l.damaged_quantity ?? '0',
            location_id: storeFor(l.item_code ?? Object.keys(items).find((k) => items[k].id === l.item_id) ?? 'RM-').id,
            lot_number: l.lot_number,
            supplier_lot_number: l.supplier_lot_number,
            manufactured_on: l.manufactured_on,
            expires_on: l.expires_on,
          })),
        }, g.version);
      }
      g = await call('POST', `${PR}/goods-receipts/${g.id}/validate`, {}, g.version);
      g = await call('POST', `${PR}/goods-receipts/${g.id}/post`, {}, g.version);
      console.log(`  + ${r.receipt_number}: ${g.status}`);
    });
  }
}

// =============================================================================================
// Planning & scheduling
// =============================================================================================
const PL = '/api/v1/planning';
if (want('planning')) {
  const machinesByCode = byCode(await list('/api/v1/machines'), 'machine_code');
  const mc = (c) => machinesByCode[c];

  console.log('\nPlanning calendars & resources');
  const shiftsFor = (days) =>
    days.flatMap((d) => [
      { day_of_week: d, shift_code: 'MORNING', start_time: '06:00', end_time: '14:00', break_minutes: 30 },
      { day_of_week: d, shift_code: 'EVENING', start_time: '14:00', end_time: '22:00', break_minutes: 30 },
    ]);
  const cal = await ensure('calendar', `${PL}/calendars`, 'CMB-2SHIFT', {
    site_id: plant.id,
    code: 'CMB-2SHIFT',
    name: 'Colombo plant - 2 shifts, Mon-Sat',
    time_zone: 'Asia/Colombo',
    is_default: true,
    shifts: shiftsFor([1, 2, 3, 4, 5, 6]),
  });
  await ensure('calendar', `${PL}/calendars`, 'CMB-QC', {
    site_id: plant.id,
    code: 'CMB-QC',
    name: 'QC lab - day shift',
    time_zone: 'Asia/Colombo',
    shifts: [1, 2, 3, 4, 5].map((d) => ({ day_of_week: d, shift_code: 'DAY', start_time: '08:00', end_time: '17:00', break_minutes: 60 })),
  });
  if (cal?.id) {
    await step('calendar exception', async () => {
      const d = await call('GET', `${PL}/calendars/${cal.id}`);
      if ((d.exceptions ?? []).length) return;
      await call('POST', `${PL}/calendars/${cal.id}/exceptions`, { exception_date: date(14), exception_type: 'closed', reason: 'Christmas Day' }, d.version);
    });
  }
  await whenEmpty('capacity profiles', `${PL}/capacity-profiles`, async () => {
    for (const [c, units, eff] of [['MC-MIX-01', 1, '95'], ['MC-MIX-02', 1, '92'], ['MC-OVN-01', 1, '90'], ['MC-KET-01', 1, '93'], ['MC-KET-02', 1, '93'], ['MC-FIL-01', 1, '88'], ['MC-PCK-01', 1, '94'], ['MC-PCK-02', 1, '91']]) {
      if (mc(c)) await step(`capacity ${c}`, () => eventually(() => call('POST', `${PL}/capacity-profiles`, { site_id: plant.id, resource_type: 'machine', resource_id: mc(c).id, calendar_id: cal.id, capacity_units: units, efficiency_pct: eff }), 'machine projection'));
    }
  });
  await whenEmpty('compatibility rules', `${PL}/compatibility-rules`, async () => {
    for (const [wc, item, machine, type, factor, reason] of [
      ['FILL', 'FG-TSAUCE-400', 'MC-FIL-01', 'preferred', '1', null],
      ['FILL', 'FG-CSAUCE-400', 'MC-FIL-01', 'allowed', '0.9', 'Chili blend slows filling'],
      ['COOK', 'SF-SAUCE-BASE', 'MC-KET-01', 'preferred', '1', null],
      ['COOK', 'SF-SAUCE-BASE', 'MC-KET-02', 'allowed', '1', null],
      ['MIX', 'SF-DOUGH', 'MC-MIX-02', 'allowed', '0.95', 'Older gearbox'],
    ]) {
      if (mc(machine)) await step(`compat ${machine}`, () => call('POST', `${PL}/compatibility-rules`, { site_id: plant.id, work_center_id: wcs[wc].id, item_id: items[item].id, machine_id: mc(machine).id, rule_type: type, rate_factor: factor, reason }));
    }
  });
  await whenEmpty('labor requirements', `${PL}/labor-requirements`, async () => {
    for (const [wc, skill, level, head] of [['MIX', 'SK-MIXING', 2, 1], ['BAKE', 'SK-OVEN', 2, 2], ['COOK', 'SK-COOKING', 2, 1], ['FILL', 'SK-FILLING', 2, 1], ['PACK', 'SK-PACKING', 1, 2], ['QC', 'SK-LAB', 2, 1]]) {
      await step(`labor req ${wc}`, () => call('POST', `${PL}/labor-requirements`, { site_id: plant.id, work_center_id: wcs[wc].id, skill_code: skill, min_level: level, headcount: head }));
    }
  });
  await whenEmpty('changeover rules', `${PL}/changeover-rules`, async () => {
    for (const [from, to, minutes, notes] of [
      ['FG-TSAUCE-400', 'FG-CSAUCE-400', '20', 'Flush lines; allergen-free'],
      ['FG-CSAUCE-400', 'FG-TSAUCE-400', '45', 'Full wash to remove chili carry-over'],
    ]) {
      await step(`changeover ${from}`, () => call('POST', `${PL}/changeover-rules`, { site_id: plant.id, work_center_id: wcs.FILL.id, from_item_id: items[from].id, to_item_id: items[to].id, setup_minutes: minutes, notes }));
    }
  });

  console.log('\nProduction plans');
  const plannable = await list(`${PL}/orders/plannable?site_id=${plant.id}`).catch(() => []);
  const plans = await list(`${PL}/production-plans`);
  let weekPlan = plans.find((p) => p.name === 'Week 51 production plan');
  if (!weekPlan && plannable.length) {
    weekPlan = await step('plan week 51', async () => {
      let p = await call('POST', `${PL}/production-plans`, {
        site_id: plant.id,
        name: 'Week 51 production plan',
        description: 'Biscuits for Keells/Cargills, tomato sauce export lot',
        horizon_type: 'weekly',
        period_start: date(0),
        period_end: date(7),
        priority_level: 'high',
        assumptions: ['Oven available except Tue PM (burner service)', 'Tomato paste PO-000004 arrives by day 5'],
        orders: plannable.slice(0, 6).map((o, i) => ({ production_order_id: o.production_order_id ?? o.id, sequence: i + 1 })),
      });
      console.log(`  + plan ${p.plan_number ?? p.name}`);
      p = await advance(`${PL}/production-plans`, p, ['submit', 'approve']);
      console.log(`    status ${p.status}`);
      return p;
    });
  }
  if (!plans.some((p) => p.name === 'Week 52 draft plan')) {
    await step('plan week 52', () =>
      call('POST', `${PL}/production-plans`, {
        site_id: plant.id,
        name: 'Week 52 draft plan',
        horizon_type: 'weekly',
        period_start: date(7),
        period_end: date(14),
        orders: plannable.slice(-2).map((o) => ({ production_order_id: o.production_order_id ?? o.id })),
      }),
    );
  }

  console.log('\nScheduling');
  const runs = await list(`${PL}/scheduling-runs`);
  if (!runs.length) {
    await step('scheduling run', async () => {
      const run = await call('POST', `${PL}/scheduling-runs`, {
        site_id: plant.id,
        plan_id: weekPlan?.id ?? null,
        name: 'Week 51 finite schedule',
        horizon_start: day(0, 6),
        horizon_end: day(8, 22),
        strategy: { direction: 'forward', capacity_mode: 'finite', dispatch_rule: 'priority', material_mode: 'warn', labor_mode: 'warn' },
      });
      console.log(`  + run ${run.run_number ?? run.id}: ${run.status}`);
    });
  }
  if (!runs.some((r) => r.name === 'What-if: earliest due date')) {
    await step('scheduling run (EDD what-if)', () =>
      call('POST', `${PL}/scheduling-runs`, {
        site_id: plant.id,
        name: 'What-if: earliest due date',
        production_order_ids: orders.filter((o) => !['completed', 'closed', 'cancelled'].includes(o.status)).map((o) => o.id),
        horizon_start: day(0, 6),
        horizon_end: day(8, 22),
        strategy: { dispatch_rule: 'edd', capacity_mode: 'finite' },
      }),
    );
  }
  const schedules = await list(`${PL}/schedules`);
  console.log(`  ${schedules.length} schedules`);
  // Publish the first schedule's draft version (submit → approve → publish).
  for (const sch of schedules.slice(0, 1)) {
    await step(`publish ${sch.schedule_number}`, async () => {
      const d = await call('GET', `${PL}/schedules/${sch.id}`);
      if (d.published_version_id) return;
      const v = d.versions.find((x) => x.id === d.latest_version_id) ?? d.versions[0];
      const done = await advance(`${PL}/schedule-versions`, v, ['submit', 'approve', 'publish']);
      console.log(`  + ${sch.schedule_number} v${v.version_no}: ${done.status}`);
    });
  }
  if (schedules[0] && !(await list(`${PL}/schedule-revisions`)).length) {
    await step('schedule revision', async () => {
      const rev = await call('POST', `${PL}/schedules/${schedules[0].id}/revisions`, {
        revision_type: 'machine_breakdown',
        scope: 'full',
        reason: 'Filler MC-FIL-01 faulted (capper torque head); shift sauce filling by one day',
        blocked_resources: mc('MC-FIL-01') ? [{ resource_id: mc('MC-FIL-01').id, start_at: day(1, 6), end_at: day(1, 22) }] : [],
      });
      console.log(`  + revision ${rev.revision_number ?? rev.id}`);
      await call('POST', `${PL}/schedule-revisions/${rev.id}/reschedule`, {}, rev.version).catch(() => null);
    });
  }

  // Planning exceptions are raised by events that hit published schedules: a reported
  // breakdown and a machine stop on scheduled machines.
  if (!(await list(`${PL}/exceptions`)).length && schedules.length) {
    await step('breakdown on scheduled oven', () =>
      call('POST', '/api/v1/maintenance/breakdowns', {
        site_id: plant.id,
        machine_id: mc('MC-OVN-01').id,
        title: 'Oven belt drive tripped',
        symptoms: 'Belt stopped, drive overload alarm',
        severity: 'major',
        operational_impact: 'line_stopped',
        occurred_at: new Date(Date.now() - 20 * 60e3).toISOString(),
        source: 'operator',
      }),
    );
    for (const c of ['MC-KET-01', 'MC-MIX-01']) {
      await step(`stop ${c}`, () => call('POST', `/api/v1/machines/${mc(c).id}/status-transitions`, { status: 'unplanned_downtime', reason: 'Unplanned stop' }));
    }
    console.log('  + breakdown & machine stops (planning exceptions follow)');
  }

  console.log('\nPriorities');
  const prios = await list(`${PL}/production-priorities?site_id=${plant.id}`).catch(() => []);
  if (!prios.some((p) => p.reason || p.priority_reason)) {
    for (const [i, o] of orders.entries()) {
      await step(`priority ${o.order_number}`, () =>
        call('POST', `${PL}/production-priorities`, {
          production_order_id: o.id,
          priority_level: ['critical', 'high', 'normal', 'normal', 'low', 'high', 'normal'][i % 7],
          customer_importance: [5, 4, 3, 3, 2, 4, 3][i % 7],
          due_date: date(2 + i),
          reason: ['Export vessel cut-off', 'Key account weekly order', 'Stock replenishment', 'Stock replenishment', 'Awaiting sales confirmation', 'Promotion launch', 'Safety stock'][i % 7],
        }),
      );
    }
  }

  console.log('\nCapacity & material planning');
  if (!(await list(`${PL}/capacity-plans`)).length) {
    await step('capacity plan', async () => {
      const cp = await call('POST', `${PL}/capacity-plans`, {
        site_id: plant.id,
        name: 'December capacity check',
        source_type: 'open_orders',
        window_start: date(0),
        window_end: date(21),
        bucket: 'week',
      });
      await call('POST', `${PL}/capacity-plans/${cp.id}/calculate`, {}, cp.version);
      console.log('  + capacity plan (calculated)');
    });
  }
  await step('material check', () => call('POST', `${PL}/material-planning/check`, { site_id: plant.id, plan_id: weekPlan?.id ?? null }));
  if (!(await list(`${PL}/material-planning/procurement-requests`)).length) {
    await step('procurement request', () =>
      call('POST', `${PL}/material-planning/procurement-requests`, {
        site_id: plant.id,
        item_id: items['RM-CHILI'].id,
        quantity: '500',
        need_date: date(6),
        plan_id: weekPlan?.id ?? null,
        notes: 'Chili sauce run needs more puree than on hand',
      }),
    );
  }
}

// =============================================================================================
// Workflow & approvals
// =============================================================================================
const WFL = '/api/v1/workflow';
if (want('workflow')) {
  console.log('\nWorkflow definitions');
  const defs = byCode(await list(`${WFL}/definitions`));
  for (const [template, c, name] of [
    ['GENERAL_APPROVAL', 'HMFM_GENERAL', 'General approval'],
    ['PURCHASE_APPROVAL', 'HMFM_PURCHASE', 'Purchase approval'],
    ['MAINTENANCE_APPROVAL', 'HMFM_MAINT', 'Maintenance approval'],
    ['PRODUCTION_CHANGE', 'HMFM_PROD_CHANGE', 'Production change request'],
    ['QUALITY_DISPOSITION', 'HMFM_QA_DISP', 'Quality deviation / disposition'],
    ['PLAN_APPROVAL', 'HMFM_PLAN', 'Plan & schedule revision approval'],
    ['EXCEPTION_RESPONSE', 'HMFM_EXCEPTION', 'Exception response approval'],
  ]) {
    let d = defs[c];
    if (!d) {
      d = await step(`definition ${c}`, () => call('POST', `${WFL}/definitions/from-template`, { template_code: template, code: c, name }));
      if (!d) continue;
      console.log(`  + definition ${c}`);
    }
    if (c === 'HMFM_PLAN') continue; // left as a draft for the designer
    await step(`publish ${c}`, async () => {
      let cur = await call('GET', `${WFL}/definitions/${d.id}`);
      if (!cur.published_version_id && cur.draft_version_id) {
        // Publishing checks the draft version's own version number, not the definition's.
        const draft = await call('GET', `${WFL}/definitions/${d.id}/draft`);
        await call('POST', `${WFL}/definitions/${d.id}/publish`, { change_note: 'Initial version' }, draft.version);
        console.log(`  + published ${c}`);
        cur = await call('GET', `${WFL}/definitions/${d.id}`);
      }
      if (cur.status !== 'active') {
        await advance(`${WFL}/definitions`, cur, ['activate']);
        console.log(`  + activated ${c}`);
      }
    });
  }

  // The demo plant has a single approver (the owner): let the owner act for the approver roles
  // the templates use, so "My approval tasks" lists them. Holders of the role itself still count.
  console.log('\nRole mappings');
  const mapped = new Set(rowsOf(await call('GET', `${WFL}/role-mappings`)).map((m) => m.role_code));
  for (const [role, description] of [
    ['department_manager', 'Department heads; the owner covers in the demo plant'],
    ['factory_manager', 'Plant head'],
    ['procurement_manager', 'Purchasing approvals'],
    ['maintenance_manager', 'Maintenance approvals'],
    ['quality_manager', 'Quality dispositions'],
    ['supervisor', 'Shift supervisors'],
    ['scheduling_supervisor', 'Schedule revisions'],
  ]) {
    if (mapped.has(role)) {
      console.log(`  = role mapping ${role}`);
      continue;
    }
    const m = await step(`role mapping ${role}`, () => call('PUT', `${WFL}/role-mappings`, { role_code: role, maps_to: ['owner'], description }));
    if (m) console.log(`  + role mapping ${role} → owner`);
  }

  console.log('\nAuthority limits & delegations');
  await whenEmpty('authority limits', `${WFL}/authority-limits`, async () => {
    for (const [role, category, amount] of [
      ['factory_manager', 'procurement', '5000000'],
      ['procurement_manager', 'procurement', '1500000'],
      ['supervisor', 'production', '250000'],
      ['maintenance_manager', 'maintenance', '750000'],
      ['quality_manager', 'quality', '500000'],
      ['owner', 'general', '10000000'],
    ]) {
      const a = await step(`authority ${role}`, () => call('POST', `${WFL}/authority-limits`, { role_code: role, category, max_amount: amount, currency: 'LKR', valid_from: '2026-01-01T00:00:00Z' }));
      if (a) console.log(`  + authority limit ${role} ${category} ≤ ${amount} LKR`);
    }
  });
  const other = members.find((m) => m.user_id !== USER_ID && m.status === 'active');
  if (other) {
    await whenEmpty('delegations', `${WFL}/delegations`, () =>
      step('delegation', () =>
        call('POST', `${WFL}/delegations`, { delegate_id: other.user_id, category: 'quality', starts_at: day(10, 0), ends_at: day(24, 0), reason: 'Leave cover' })
          // Workflow only knows members it has seen events for; an older member may be missing.
          .catch((e) => (e.problem?.code === 'USER_NOT_FOUND' ? console.log('  - delegation skipped: workflow does not know the delegate') : Promise.reject(e))),
      ),
    );
  }

  console.log('\nRequests');
  const reqs = await list(`${WFL}/requests`);
  // Requests raised from a module point at the record they are about.
  const firstOf = async (path, ref) => {
    const r = (await list(path).catch(() => []))[0];
    return r ? { id: r.id, ref: r[ref] ?? null } : {};
  };
  const sources = {
    production: { type: 'production_order', ...(orders[1] ? { id: orders[1].id, ref: orders[1].order_number } : {}) },
    procurement: { type: 'purchase_requisition', ...(await firstOf(`${PR}/requisitions`, 'requisition_number')) },
    maintenance: { type: 'maintenance_work_order', ...(await firstOf(`${MT}/work-orders`, 'wo_number')) },
    quality: { type: 'non_conformance', ...(await firstOf('/api/v1/quality/non-conformances', 'ncr_number')) },
  };
  for (const [title, category, def, prio, amount, source, submit, description] of [
    ['Overtime approval - Saturday biscuit run', 'production', 'HMFM_GENERAL', 'high', '185000', 'production', true, '2 operators × 8 h overtime to recover the oven breakdown'],
    ['Emergency purchase - tomato paste top-up', 'procurement', 'HMFM_PURCHASE', 'urgent', '1450000', 'procurement', true, 'Export lot at risk; air-freight 2 drums'],
    ['Contractor for oven burner overhaul', 'maintenance', 'HMFM_MAINT', 'normal', '620000', 'maintenance', true, 'Annual burner overhaul by OEM contractor'],
    ['Use-as-is concession: label misprint lot L-2026-118', 'quality', 'HMFM_QA_DISP', 'normal', null, 'quality', true, 'Batch code faint but legible; customer informed'],
    ['New metal detector for sauce line', 'general', 'HMFM_GENERAL', 'low', '2400000', 'manual', false, 'Capex request draft for 2027 budget'],
    ['Visitor access - customer audit (Cargills)', 'general', 'HMFM_GENERAL', 'normal', null, 'manual', true, 'Audit team of 3 on the 18th'],
  ]) {
    if (reqs.some((r) => r.title === title)) {
      console.log(`  = request ${title}`);
      continue;
    }
    const r = await step(`request ${title}`, () =>
      call('POST', `${WFL}/requests`, {
        site_id: plant.id,
        title,
        description,
        category,
        priority: prio,
        definition_code: def,
        // Without a source record the request is filed as a manual one.
        source_module: sources[source]?.id ? source : 'manual',
        source_type: sources[source]?.id ? sources[source].type : null,
        source_id: sources[source]?.id ?? null,
        source_reference: sources[source]?.ref ?? null,
        department_id: departments[category === 'quality' ? 'QA' : category === 'maintenance' ? 'MAINT' : category === 'procurement' ? 'STORES' : 'PROD']?.id ?? null,
        amount,
        currency: amount ? 'LKR' : null,
        due_at: day(3, 17),
        submit,
      }),
    );
    if (r) console.log(`  + request ${r.request_number ?? title}: ${r.status}`);
  }
  // Decide two tasks so history and reports have decided requests. The owner raised every request
  // and is the only approver, so "requester cannot approve" is made overridable for these two
  // decisions (each records its override reason) and restored afterwards.
  await step('decide tasks', async () => {
    const all = await list(`${WFL}/tasks?scope=all`);
    if (all.some((x) => x.status === 'completed')) return;
    const pending = all.filter((x) => x.status === 'pending').slice(0, 2);
    if (!pending.length) return;
    const original = rowsOf(await call('GET', `${WFL}/sod-rules`)).map(({ rule_type, category, active, overridable }) => ({ rule_type, category, active, overridable }));
    const relaxed = original.map((r) => (r.rule_type === 'requester_cannot_approve' ? { ...r, overridable: true } : r));
    await call('PUT', `${WFL}/sod-rules`, { rules: relaxed });
    try {
      for (const [i, t] of pending.entries()) {
        const action = i === 0 ? 'approve' : 'reject';
        await call('POST', `${WFL}/tasks/${t.id}/${action}`, { comment: i === 0 ? 'OK to proceed' : 'Not in this quarter\'s budget', reason: i === 0 ? null : 'Budget not available', sod_override_reason: 'Single approver in the demo plant' }, t.version);
        console.log(`  + ${action === "approve" ? "approved" : "rejected"} task on ${t.request_number ?? t.request_id}`);
      }
    } finally {
      await call('PUT', `${WFL}/sod-rules`, { rules: original });
      console.log('  = separation-of-duties rules restored');
    }
  });

  console.log('\nProduction change requests');
  const changes = await list(`${WFL}/change-requests`);
  const open = orders.filter((o) => !['completed', 'closed', 'cancelled'].includes(o.status));
  for (const [i, [cat, title, reason, values, risk, submit]] of [
    ['quantity', 'Increase biscuit run to 6000 packs', 'Promotion uplift from Keells', { planned_quantity: '6000' }, 'medium', true],
    ['dates', 'Delay sauce base by one day', 'Filler down for repair', { planned_start_at: day(3, 6), planned_end_at: day(3, 14) }, 'low', true],
    ['priority', 'Expedite chili sauce order', 'Customer pulled forward delivery', { priority: 1 }, 'high', false],
  ].entries()) {
    const o = open[i];
    if (!o || changes.some((c) => c.title === title)) continue;
    await step(`change ${title}`, () =>
      call('POST', `${WFL}/change-requests`, {
        production_order_id: o.id,
        change_category: cat,
        title,
        reason,
        proposed_values: values,
        impact: { production: 'Line plan to be re-sequenced', material: cat === 'quantity' ? 'Extra 290 kg flour' : null },
        risk,
        definition_code: 'HMFM_PROD_CHANGE',
        submit,
      }),
    );
  }
}

// =============================================================================================
// Production execution (records, WIP; also what cost & performance calculates from)
// =============================================================================================
const PO = '/api/v1/production-orders';
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const workOrdersOf = async (o) => (o ? (await list(`/api/v1/work-orders?order_id=${o.id}`)).sort((a, b) => a.operation_code.localeCompare(b.operation_code)) : []);

/**
 * Put an employee on a production work order (workforce) and run the task: completed tasks carry
 * worked time, which cost & performance turns into labour cost. Workforce takes crew only on open
 * work orders, and times may be backdated at most 24 h. `end` null leaves the task in progress.
 */
let employeesByNumber;
async function assignCrew(wo, [num, role, start, end]) {
  employeesByNumber ??= byCode(await list('/api/v1/workforce/employees'), 'employee_number');
  const e = employeesByNumber[num];
  if (!wo || !e) return;
  const existing = await list(`/api/v1/workforce/work-orders/${wo.id}/assignments`).catch(() => []);
  if (existing.some((a) => a.employee_id === e.id || a.employee?.id === e.id)) return console.log(`  = ${num} on ${wo.work_order_number}`);
  if (['completed', 'cancelled', 'rejected'].includes(wo.status)) return;
  const a = await step(`crew ${num} ${wo.work_order_number}`, () =>
    eventually(
      () => call('POST', `/api/v1/workforce/work-orders/${wo.id}/assignments`, { employee_id: e.id, assignment_role: role, planned_start_at: hoursAgo(start), planned_end_at: hoursAgo(end ?? -4), override_reason: 'Cross-trained on this line' }),
      'work order in workforce',
      10,
    ),
  );
  if (!a) return;
  const done = await step(`run ${num} ${wo.work_order_number}`, () =>
    advance('/api/v1/workforce/task-assignments', a, end === null ? ['start'] : ['start', 'complete'], { start: { at: hoursAgo(start) }, complete: end === null ? {} : { at: hoursAgo(end) } }),
  );
  console.log(`  + ${num} ${role} on ${wo.work_order_number}: ${done?.status ?? a.status}`);
}

/** Run an order's work orders in operation order: start, crew, output records, complete. */
async function runWorkOrders(order, plan) {
  const wos = await workOrdersOf(order);
  for (const [i, wo0] of wos.entries()) {
    const p = plan[i];
    if (!p) break;
    let wo = await call('GET', `/api/v1/work-orders/${wo0.id}`);
    if (wo.status === 'completed') continue;
    if (!wo.workstation) {
      // Starting needs a workstation: take the first one of the work order's work center.
      const ws = Object.values(workstations).find((w) => w.work_center_id === wo.work_center.id && w.status === 'active');
      if (ws) wo = await step(`workstation ${wo.work_order_number}`, () => call('PATCH', `/api/v1/work-orders/${wo.id}`, { workstation_id: ws.id }, wo.version)) ?? wo;
    }
    if (wo.allowed_actions.includes('start')) {
      wo = await step(`start ${wo.work_order_number}`, () => call('POST', `/api/v1/work-orders/${wo.id}/start`, {}, wo.version)) ?? wo;
    }
    for (const c of p.crew ?? []) await assignCrew(wo, c);
    for (const [good, scrap, rework, note] of p.records) {
      const rec = await step(`record ${wo.work_order_number}`, () =>
        call('POST', `/api/v1/work-orders/${wo.id}/records`, {
          good_quantity: String(good),
          scrap_quantity: String(scrap),
          rework_quantity: String(rework),
          scrap_reason: scrap ? 'Out of spec' : null,
          notes: note,
        }),
      );
      if (rec) console.log(`  + ${wo.work_order_number} ${wo.operation_code}: good ${good}, scrap ${scrap}, rework ${rework}`);
    }
    if (p.complete) {
      const cur = await call('GET', `/api/v1/work-orders/${wo.id}`);
      if (cur.allowed_actions.includes('complete')) {
        await step(`complete ${wo.work_order_number}`, () => call('POST', `/api/v1/work-orders/${cur.id}/complete`, {}, cur.version));
        console.log(`  + completed ${wo.work_order_number}`);
      }
    }
  }
}
if (want('production')) {
  console.log('\nProduction execution');
  // Per operation: crew [employee, role, started h ago, finished h ago | null], output records
  // [good, scrap, rework, note], and whether to complete the work order.
  const doughPlan = [
    { crew: [['E-1004', 'operator', 7, 5], ['E-1006', 'operator', 7, 5]], records: [[620, 8, 0, 'First mix batch'], [364, 8, 0, null]], complete: true },
    { crew: [['E-1005', 'operator', 4.5, 2]], records: [[600, 4, 0, null], [376, 4, 0, 'Last proof batch']], complete: true },
  ];
  const biscPlan = [
    {
      crew: [['E-1008', 'operator', 8, 4.5], ['E-1007', 'operator', 1.5, null], ['E-1002', 'supervisor', 1.5, null]],
      records: [[1450, 35, 0, 'Shift A'], [880, 22, 18, 'Shift B: broken biscuits to rework']],
      complete: false,
    },
  ];
  // Each order is run only while it has no production records yet (re-runnable).
  const hasRecords = async (o) => (await list(`${PO}/${o.id}/records`).catch(() => [])).length > 0;
  // Dough: run every operation to the end and complete the order (1000 in, 16 + 8 scrapped).
  const dough = orders.find((o) => o.item?.code === 'SF-DOUGH');
  // Biscuits: first operation part-way, with scrap and rework; the rest still to come.
  const bisc = orders.find((o) => o.item?.code === 'FG-BISC-200');
  for (const [o, plan] of [[dough, doughPlan], [bisc, biscPlan]]) {
    if (!o) continue;
    if (await hasRecords(o)) {
      console.log(`  = ${o.order_number} has production records`);
      // Top up crew on work orders that are still open.
      const wos = await workOrdersOf(o);
      for (const [i, p] of plan.entries()) for (const c of p.crew) await assignCrew(wos[i], c);
      continue;
    }
    const started = await step(`start ${o.order_number}`, async () => advance(PO, await call('GET', `${PO}/${o.id}`), ['start']));
    if (started) await runWorkOrders(started, plan);
  }
  if (dough) {
    await step(`complete ${dough.order_number}`, async () => {
      const cur = await call('GET', `${PO}/${dough.id}`);
      if (cur.status !== 'in_progress') return;
      const done = await advance(PO, cur, ['complete'], { complete: { reason: 'Dough scrapped at mixing and proofing (24 kg)' } });
      console.log(`  + ${done.order_number}: ${done.status}`);
    });
  }

  // Sauce base: release so the shop floor sees it queued.
  const sauce = orders.find((o) => o.item?.code === 'SF-SAUCE-BASE');
  if (sauce && sauce.status === 'planned') {
    await step(`release ${sauce.order_number}`, async () => {
      const done = await advance(PO, await call('GET', `${PO}/${sauce.id}`), ['release']);
      console.log(`  + ${done.order_number}: ${done.status}`);
    });
  }
}

// =============================================================================================
// Cost & Performance
// =============================================================================================
const CP = '/api/v1/cost-performance';
async function seedCostPerformance() {
  const allMachines = byCode(await list('/api/v1/machines'), 'machine_code');
  const month = date(0).slice(0, 7);
  const prev = new Date(`${month}-01T00:00:00Z`);
  prev.setUTCMonth(prev.getUTCMonth() - 1);
  const prevMonth = prev.toISOString().slice(0, 7);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).toISOString().slice(0, 10);

  console.log('\nPerformance calendar');
  await step('calendar', async () => {
    const cur = await call('GET', `${CP}/calendars/${plant.id}`).catch(() => null);
    if (cur?.shifts?.length) return console.log('  = calendar');
    const shifts = [];
    for (let wd = 1; wd <= 6; wd++) {
      shifts.push({ weekday: wd, name: 'A', start: '06:00', end: '14:00' }, { weekday: wd, name: 'B', start: '14:00', end: '22:00' });
    }
    await call('PUT', `${CP}/calendars/${plant.id}`, { name: 'Colombo plant two shifts', shifts, closed_dates: [`${month.slice(0, 4)}-12-25`] }, cur?.version ?? 0);
    console.log('  + calendar Colombo plant two shifts');
  });

  console.log('\nDowntime reasons');
  const reasons = {};
  for (const [c, name, category, planned] of [
    ['BRK-MECH', 'Mechanical breakdown', 'equipment_breakdown', false],
    ['BRK-ELEC', 'Electrical fault', 'equipment_breakdown', false],
    ['PM', 'Preventive maintenance', 'preventive_maintenance', true],
    ['CHG-OVER', 'Product changeover', 'setup_changeover', true],
    ['CIP', 'Cleaning in place', 'planned_shutdown', true],
    ['NO-MAT', 'Waiting for material', 'material_shortage', false],
    ['NO-CREW', 'No operator', 'workforce_shortage', false],
    ['QA-HOLD', 'Quality hold', 'quality_failure', false],
    ['POWER', 'CEB power cut', 'power_interruption', false],
  ]) {
    reasons[c] = await step(`reason ${c}`, () => ensure('downtime reason', `${CP}/downtime-reasons`, c, { code: c, name, category, is_planned: planned }));
  }

  console.log('\nIdeal cycle times');
  const icts = await list(`${CP}/ideal-cycle-times`);
  for (const [mc, item, secs, notes] of [
    ['MC-MIX-01', 'SF-DOUGH', '3.6', '200 kg batch in 12 min'],
    ['MC-OVN-01', 'FG-BISC-200', '0.9', 'Tunnel oven at 4000 packs/h'],
    ['MC-KET-01', 'SF-SAUCE-BASE', '2.4', '1000 L batch in 40 min'],
    ['MC-FIL-01', 'FG-TSAUCE-400', '0.6', '100 bottles/min'],
    ['MC-FIL-01', 'FG-CSAUCE-400', '0.6', '100 bottles/min'],
    ['MC-PCK-01', 'FG-BISC-200', '0.5', 'Flow wrapper 120 packs/min'],
  ]) {
    const m = allMachines[mc];
    if (!m || !items[item]) continue;
    if (icts.some((r) => r.machine?.id === m.id && r.item?.id === items[item].id)) {
      console.log(`  = ideal cycle ${mc} ${item}`);
      continue;
    }
    const r = await step(`ideal cycle ${mc} ${item}`, () =>
      call('POST', `${CP}/ideal-cycle-times`, { site_id: plant.id, machine_id: m.id, item_id: items[item].id, seconds_per_unit: secs, effective_from: `${prevMonth}-01`, notes }),
    );
    if (r) console.log(`  + ideal cycle ${mc} ${item}: ${secs} s/unit`);
  }

  console.log('\nExchange rates');
  await whenEmpty('exchange rates', `${CP}/exchange-rates`, async () => {
    for (const [from, rate, d] of [
      ['LKR', '0.00334', -30],
      ['LKR', '0.00338', -1],
      ['EUR', '1.08', -1],
      ['GBP', '1.27', -1],
      ['INR', '0.0118', -1],
    ]) {
      await step(`fx ${from}`, () => call('POST', `${CP}/exchange-rates`, { from_currency: from, to_currency: 'USD', rate, effective_date: date(d), source: 'Central Bank of Sri Lanka' }));
    }
  });

  // Rates and standard costs go draft → submitted → approved (active).
  const rateFlow = async (kind, label, row) => {
    if (!row) return;
    const done = await step(`approve ${label}`, () => advance(`${CP}/${kind}`, row, ['submit', 'approve']));
    if (done) console.log(`  + ${label}: ${done.status}`);
  };

  console.log('\nLabour rates');
  const labor = await list(`${CP}/labor-rates`);
  for (const [scope, dept, hourly, allowance, burden, notes] of [
    ['site', null, '2.80', '0.20', '12', 'Plant default for operators'],
    ['department', 'PROD', '3.10', '0.25', '12', 'Production operators'],
    ['department', 'QA', '3.60', '0', '12', 'QC technicians'],
    ['department', 'MAINT', '4.20', '0.30', '12', 'Maintenance technicians'],
  ]) {
    const scope_id = dept ? departments[dept]?.id : null;
    if (dept && !scope_id) continue;
    const label = `labour rate ${dept ?? 'plant'}`;
    if (labor.some((r) => r.scope === scope && (r.scope_id ?? null) === scope_id)) {
      console.log(`  = ${label}`);
      continue;
    }
    const r = await step(label, () =>
      call('POST', `${CP}/labor-rates`, { site_id: plant.id, scope, scope_id, regular_hourly: hourly, overtime_multiplier: '1.5', shift_allowance_hourly: allowance, employer_burden_pct: burden, notes, effective_from: `${prevMonth}-01` }),
    );
    await rateFlow('labor-rates', label, r);
  }

  console.log('\nMachine rates');
  const mrates = await list(`${CP}/machine-rates`);
  for (const [scope, mc, method, operating, consumables, kwh, tooling, downtime, notes] of [
    ['site', null, 'hourly', '6.00', '0.80', null, '0', '4.00', 'Plant default'],
    ['machine', 'MC-OVN-01', 'hybrid', '9.50', '1.20', '0.16', '0', '22.00', 'Gas-fired tunnel oven; electricity metered'],
    ['machine', 'MC-MIX-01', 'hourly', '7.00', '0.60', null, '0', '8.00', null],
    ['machine', 'MC-FIL-01', 'hourly', '8.50', '1.10', null, '0.002', '15.00', 'Includes nozzle wear'],
  ]) {
    const scope_id = mc ? allMachines[mc]?.id : null;
    if (mc && !scope_id) continue;
    const label = `machine rate ${mc ?? 'plant'}`;
    if (mrates.some((r) => r.scope === scope && (r.scope_id ?? null) === scope_id)) {
      console.log(`  = ${label}`);
      continue;
    }
    const r = await step(label, () =>
      call('POST', `${CP}/machine-rates`, {
        site_id: plant.id, scope, scope_id, method, operating_hourly: operating, consumables_hourly: consumables,
        energy_rate_per_kwh: kwh, energy_included: method === 'hourly', tooling_per_unit: tooling, downtime_hourly: downtime, notes, effective_from: `${prevMonth}-01`,
      }),
    );
    await rateFlow('machine-rates', label, r);
  }

  console.log('\nStandard costs');
  const stds = await list(`${CP}/standard-costs`);
  for (const [item, mat, lab, mach, ovh, submit] of [
    ['SF-DOUGH', '0.42', '0.03', '0.02', '0.02', true],
    ['SF-SAUCE-BASE', '0.55', '0.02', '0.03', '0.02', true],
    ['FG-BISC-200', '0.21', '0.02', '0.03', '0.02', true],
    ['FG-TSAUCE-400', '0.48', '0.03', '0.02', '0.03', true],
    ['FG-CSAUCE-400', '0.52', '0.03', '0.02', '0.03', false],
  ]) {
    if (!items[item]) continue;
    const label = `standard cost ${item}`;
    if (stds.some((r) => r.item?.id === items[item].id)) {
      console.log(`  = ${label}`);
      continue;
    }
    const r = await step(label, () =>
      call('POST', `${CP}/standard-costs`, { site_id: plant.id, item_id: items[item].id, material_per_unit: mat, labor_per_unit: lab, machine_per_unit: mach, overhead_per_unit: ovh, effective_from: `${prevMonth}-01`, notes: submit ? null : 'Draft: awaiting new chili supplier price' }),
    );
    if (submit) await rateFlow('standard-costs', label, r);
    else if (r) console.log(`  + ${label}: draft`);
  }

  console.log('\nCost periods');
  const periods = await list(`${CP}/periods`);
  for (const p of [prevMonth, month]) {
    if (periods.some((r) => r.period === p)) {
      console.log(`  = period ${p}`);
      continue;
    }
    const r = await step(`period ${p}`, () => call('POST', `${CP}/periods`, { site_id: plant.id, period: p }));
    if (r) console.log(`  + period ${p}: ${r.status}`);
  }

  console.log('\nCalculations');
  const active = (await list(PO)).filter((o) => ['in_progress', 'completed', 'closed'].includes(o.status));
  if (active.length) {
    await step('calculate order costs', () => call('POST', `${CP}/production-costs/calculate`, { order_ids: active.map((o) => o.id), reason: 'Demo seed' }));
    console.log(`  + order costs for ${active.map((o) => o.order_number).join(', ')}`);
  }
  await step('calculate machine performance', () => call('POST', `${CP}/machine-performance/calculate`, { site_id: plant.id, from: date(-14), to: date(0), reason: 'Demo seed' }));
  console.log('  + machine performance, last 14 days');

  console.log('\nDowntime events');
  const events = await list(`${CP}/downtime-events`);
  const reasonFor = { equipment_breakdown: 'BRK-MECH', preventive_maintenance: 'PM', setup_changeover: 'CHG-OVER', planned_shutdown: 'CIP' };
  let resolved = 0;
  for (const e of events) {
    let cur = e;
    if (!cur.reason && cur.allowed_actions.includes('classify')) {
      const rc = reasons[reasonFor[cur.category] ?? 'BRK-MECH'];
      if (!rc) continue;
      cur = (await step(`classify ${e.number}`, () => call('POST', `${CP}/downtime-events/${cur.id}/classify`, { reason_id: rc.id, notes: 'Classified by shift supervisor' }, cur.version))) ?? cur;
      console.log(`  + classified ${e.number}: ${rc.code}`);
    }
    // Close out two of the open stops so the list shows every status.
    if (resolved < 2 && cur.status === 'open' && cur.allowed_actions.includes('resolve')) {
      const done = await step(`resolve ${e.number}`, () =>
        advance(`${CP}/downtime-events`, cur, ['resolve', 'close', 'verify'], { resolve: { resolution: 'Replaced worn coupling; test run OK', ended_at: cur.ended_at ?? new Date().toISOString() } }),
      );
      if (done) {
        resolved++;
        console.log(`  + ${e.number}: ${done.status}`);
      }
    }
  }
  if (allMachines['MC-PCK-01'] && !events.some((e) => e.source === 'manual')) {
    const r = await step('manual downtime', () =>
      call('POST', `${CP}/downtime-events`, {
        site_id: plant.id, machine_id: allMachines['MC-PCK-01'].id, started_at: day(-2, 10, 15), ended_at: day(-2, 10, 55),
        reason_id: reasons['NO-MAT']?.id ?? null, production_order_ids: active.slice(-1).map((o) => o.id), notes: 'Film reel not staged at line',
      }),
    );
    if (r) console.log(`  + manual downtime ${r.number}`);
  }

  console.log('\nOverhead allocation');
  const rules = {};
  for (const [c, name, pool_type, driver, classification] of [
    ['OH-MH', 'Factory overhead by machine hours', 'overhead', 'machine_hours', 'indirect'],
    ['FAC-QTY', 'Facility cost by good quantity', 'facility', 'good_quantity', 'indirect'],
    ['MAINT-MH', 'Maintenance pool by machine hours', 'maintenance', 'machine_hours', 'maintenance'],
    ['IL-LH', 'Indirect labour by labour hours', 'indirect_labor', 'labor_hours', 'indirect'],
    ['OH-DC', 'Factory overhead by direct cost', 'overhead', 'direct_cost', 'indirect'],
  ]) {
    rules[c] = await step(`rule ${c}`, () => ensure('allocation rule', `${CP}/allocation-rules`, c, { site_id: plant.id, code: c, name, pool_type, driver, classification }));
  }
  const pools = await list(`${CP}/cost-pools`);
  for (const [pool_type, description, amount, ref, rule] of [
    // Order costs carry no machine time yet, so allocate by direct cost and good quantity.
    ['overhead', `Factory overhead ${month}`, '4200.00', `GL-6100-${month}`, 'OH-DC'],
    ['facility', `Rent, security and utilities ${month}`, '2650.00', `GL-6200-${month}`, 'FAC-QTY'],
    ['maintenance', `Maintenance department ${month}`, '1800.00', `GL-6300-${month}`, null],
    ['indirect_labor', `Supervisors and storekeepers ${month}`, '1350.00', `GL-6400-${month}`, null],
  ]) {
    let p = pools.find((x) => x.description === description);
    if (p) console.log(`  = pool ${description}`);
    else {
      p = await step(`pool ${description}`, () =>
        call('POST', `${CP}/cost-pools`, { site_id: plant.id, pool_type, description, period_start: monthStart, period_end: monthEnd, amount, source_reference: ref }),
      );
      if (!p) continue;
      console.log(`  + pool ${description}: ${amount}`);
    }
    if (rule && rules[rule] && p.status === 'open' && !p.current_run_id) {
      const run = await step(`allocate ${description}`, () => call('POST', `${CP}/allocation-runs`, { pool_id: p.id, rule_id: rules[rule].id, reason: 'Month-to-date allocation' }));
      if (run) console.log(`  + allocated ${description} by ${rules[rule].driver}`);
    }
  }

  console.log('\nCost adjustments');
  const adjustments = await list(`${CP}/cost-adjustments`);
  const dough = active.find((o) => o.status === 'completed') ?? active[0];
  const bisc = active.find((o) => o.status === 'in_progress') ?? active[0];
  for (const [o, component, classification, amount, reason, actions] of [
    [dough, 'material', 'direct', '18.40', 'Flour price correction: supplier credit note not received', ['submit', 'approve']],
    [bisc, 'overhead', 'indirect', '35.00', 'Gas surcharge for oven re-light after breakdown', ['submit']],
    [bisc, 'labor', 'direct', '-6.20', 'Overtime booked to wrong order', []],
  ]) {
    if (!o || adjustments.some((a) => a.reason === reason)) continue;
    const a = await step(`adjustment ${reason}`, () => call('POST', `${CP}/cost-adjustments`, { order_id: o.id, component, classification, amount, reason }));
    if (!a) continue;
    const done = await step(`adjustment ${a.number}`, () => advance(`${CP}/cost-adjustments`, a, actions));
    console.log(`  + adjustment ${a.number} on ${o.order_number}: ${done?.status ?? a.status}`);
  }

  console.log('\nInsights');
  const insights = await list(`${CP}/insights`);
  for (const [subject_type, subject, severity, title, rationale, evidence, action] of [
    ['machine', allMachines['MC-OVN-01'], 'warning', 'Oven availability below target',
      'Two breakdowns on the tunnel oven this week took availability to 71% against an 85% OEE target.',
      [{ label: 'Availability', value: '71%' }, { label: 'Breakdowns (7 days)', value: '2' }], { label: 'Open machine performance', href: '/cost-performance/machine-performance' }],
    ['production_order', bisc, 'info', 'Biscuit scrap trending above standard',
      'Scrap on the biscuit forming operation is 2.4% against a 1.5% standard; most from shift B broken biscuits.',
      [{ label: 'Scrap rate', value: '2.4%' }, { label: 'Standard', value: '1.5%' }], { label: 'Open production costs', href: '/cost-performance/production-costs' }],
    ['site', plant, 'error', 'Power cuts cost 3.1 machine-hours this month',
      'Grid interruptions stopped the sauce line three times; a generator changeover would recover most of it.',
      [{ label: 'Lost machine hours', value: '3.1' }], null],
  ]) {
    if (!subject || insights.some((i) => i.title === title)) continue;
    const r = await step(`insight ${title}`, () =>
      call('POST', `${CP}/insights`, { site_id: plant.id, subject_type, subject_id: subject.id, severity, title, rationale, evidence, confidence: '0.8', suggested_action: action }),
    );
    if (r) console.log(`  + insight ${title}`);
  }
  await step('detect insights', () => call('POST', `${CP}/insights/detect`, { site_id: plant.id }));
  const first = (await list(`${CP}/insights`)).find((i) => i.status === 'open' || i.status === 'new');
  if (first) await step('acknowledge insight', () => call('POST', `${CP}/insights/${first.id}/acknowledge`, { reason: 'Maintenance planner looking into it' }, first.version));

  // Close last month so the periods list shows both states (fails while it has open issues).
  const last = (await list(`${CP}/periods`)).find((p) => p.period === prevMonth);
  if (last?.allowed_actions?.includes('close')) {
    const closed = await call('POST', `${CP}/periods/${last.id}/close`, {}, last.version).catch((e) => console.log(`  - period ${prevMonth} left open: ${e.problem?.code ?? e.message}`));
    if (closed) console.log(`  + period ${prevMonth}: ${closed.status}`);
  }
}
if (want('cost')) {
  // One approver in the demo plant: separation of duties is relaxed while seeding and restored after.
  const policy = await call('GET', `${CP}/policy`);

  if (policy.sod_enabled) await call('PUT', `${CP}/policy`, { ...pick(policy), sod_enabled: false }, policy.version);
  try {
    await seedCostPerformance();
  } finally {
    if (policy.sod_enabled) {
      const now = await call('GET', `${CP}/policy`);
      await call('PUT', `${CP}/policy`, { ...pick(now), sod_enabled: true }, now.version);
      console.log('  = cost & performance separation of duties restored');
    }
  }
}
function pick(p) {
  const { base_currency, inventory_currency, money_scale, variance_threshold_pct, oee_target_pct, utilization_target_pct, planned_time_basis, utilization_basis, charge_setup_time, sod_enabled, overtime_premium_enabled } = p;
  return { base_currency, inventory_currency, money_scale, variance_threshold_pct, oee_target_pct, utilization_target_pct, planned_time_basis, utilization_basis, charge_setup_time, sod_enabled, overtime_premium_enabled };
}

// =============================================================================================
// Quality: checkpoint library, CAPA, approval delegations
// =============================================================================================
const QA = '/api/v1/quality';
if (want('quality')) {
  console.log('\nCheckpoint library');
  const types = byCode(await list(`${QA}/checkpoint-types`));
  const codes = await list(`${QA}/codes`);
  const defect = (c) => codes.find((x) => (x.code_type ?? x.type) === 'defect' && x.code === c)?.id ?? null;
  for (const [c, name, type, stage, spec] of [
    ['CORE-TEMP', 'Sauce core temperature at fill', 'TEMPERATURE', 'filling', { unit: '°C', target_value: '85', lower_limit: '82', lower_conditional_limit: '80', criticality: 'critical', instrument_type: 'Probe thermometer', instructions: 'Probe the first, middle and last bottle of each 30 min run.', min_readings: 3 }],
    ['MOISTURE', 'Biscuit moisture', 'PERCENT', 'baking', { unit: '%', target_value: '2.5', lower_limit: '1.5', upper_limit: '4.0', instrument_type: 'Moisture analyser', measurement_method: 'Halogen dryer, 105 °C' }],
    ['NET-WT', 'Net weight per pack', 'WEIGHT', 'packing', { unit: 'g', target_value: '203', lower_limit: '200', upper_limit: '210', min_readings: 5, aggregate: 'average', defect: 'UNDERSIZE' }],
    ['BRIX', 'Sauce Brix', 'NUMERIC', 'cooking', { unit: '°Bx', target_value: '30', lower_limit: '28', upper_limit: '32', instrument_type: 'Refractometer' }],
    ['SEAL', 'Pack seal integrity', 'PASS_FAIL', 'packing', { expected_boolean: true, criticality: 'critical', defect: 'DAMAGED_PACK' }],
    ['METAL-DET', 'Metal detector challenge test', 'PASS_FAIL', 'packing', { expected_boolean: true, criticality: 'critical', requires_evidence: true, instructions: 'Pass Fe 2.0, NFe 2.5 and SS 3.0 mm test pieces; all must reject.', defect: 'CONTAMINATION' }],
    ['LABEL', 'Label and batch code legible', 'CHOICE', 'packing', { allowed_values: [{ value: 'Legible', outcome: 'pass' }, { value: 'Faint', outcome: 'conditional' }, { value: 'Missing', outcome: 'fail' }], defect: 'LABEL_ERROR' }],
  ]) {
    if (!types[type]) continue;
    const { defect: d, ...rest } = spec;
    await step(`checkpoint ${c}`, () => ensure('checkpoint', `${QA}/checkpoints`, c, { code: c, name, checkpoint_type_id: types[type].id, stage, defect_code_id: d ? defect(d) : null, ...rest }));
  }

  console.log('\nCAPA');
  const capas = await list(`${QA}/capa`);
  const ncrs = await list(`${QA}/non-conformances`);
  const qaEmps = byCode(await list('/api/v1/workforce/employees'), 'employee_number');
  const allMachines = byCode(await list('/api/v1/machines'), 'machine_code');
  for (const c of [
    {
      body: { capa_type: 'corrective', source: 'ncr', title: 'Incoming lots arriving without certificates of analysis', problem_statement: 'Three incoming lots this month were received without a COA and had to be held.', priority: 2, owner: 'E-1012', defect: 'MISSING_CERT', ncr_ids: ncrs.slice(0, 3).map((n) => n.id), effectiveness_criteria: 'No lot received without a COA for 8 weeks' },
      actions: [['containment', 'Hold all open lots from the supplier until COAs are received', 'E-1013', 2], ['corrective', 'Add COA-with-delivery clause to purchase order terms', 'E-1013', 10], ['preventive', 'Block GRN posting in stores when the COA is missing', 'E-1014', 21]],
      rca: { method: 'five_whys', root_cause: 'Supplier ships COAs by email after delivery; purchase orders do not require them with the goods.', code: 'MATERIAL', whys: ['Lots held at receiving', 'No COA with the delivery', 'Supplier emails COAs later', 'PO terms do not require COA with goods', 'Terms template never updated for food-grade inputs'] },
      steps: ['start-investigation', 'add-actions', 'rca', 'plan-actions'],
      completeFirst: true,
    },
    {
      body: { capa_type: 'preventive', source: 'trend', title: 'Repeated burner faults on the tunnel oven', problem_statement: 'Two flame failures in a week stopped the biscuit line for 3 hours in total.', priority: 2, owner: 'E-1010', machine: 'MC-OVN-01', effectiveness_criteria: 'No burner-related stops for 3 months' },
      actions: [['preventive', 'Add flame rod cleaning to the weekly oven PM', 'E-1010', 7]],
      steps: ['start-investigation', 'add-actions'],
    },
    {
      body: { capa_type: 'corrective', source: 'customer', title: 'Faint batch codes on chili sauce labels', problem_statement: 'Customer reported batch code hard to read on two cases.', priority: 3, owner: 'E-1012', defect: 'LABEL_ERROR', submit: false },
      actions: [],
      steps: [],
    },
  ]) {
    const b = c.body;
    // Existing CAPAs are taken through the steps they have not passed yet (re-runnable).
    let capa = capas.find((x) => x.title === b.title);
    if (capa) console.log(`  = capa ${b.title}`);
    else {
      capa = await step(`capa ${b.title}`, () =>
        call('POST', `${QA}/capa`, {
          site_id: plant.id, capa_type: b.capa_type, source: b.source, title: b.title, problem_statement: b.problem_statement, priority: b.priority,
          owner_employee_id: qaEmps[b.owner]?.id ?? null, defect_code_id: b.defect ? defect(b.defect) : null, machine_id: b.machine ? allMachines[b.machine]?.id ?? null : null,
          ncr_ids: b.ncr_ids ?? [], investigation_due_on: date(5), implementation_due_on: date(21), verification_due_on: date(60), effectiveness_criteria: b.effectiveness_criteria ?? null, submit: b.submit ?? true,
        }),
      );
      if (!capa) continue;
    }
    for (const a of c.steps) {
      const now = await call('GET', `${QA}/capa/${capa.id}`);
      if (a === 'add-actions') {
        if ((now.actions ?? []).length) continue;
        // Actions are added while investigating, then planned.
        for (const [type, description, owner, due] of c.actions) {
          await step(`capa action ${description}`, () => call('POST', `${QA}/capa/${capa.id}/actions`, { action_type: type, description, owner_employee_id: qaEmps[owner]?.id ?? null, due_on: date(due) }));
        }
      } else if (a === 'rca') {
        if (now.status !== 'investigating') continue;
        const existing = (await list(`${QA}/rca?capa_id=${capa.id}`).catch(() => [])).find((r) => r.capa_id === capa.id);
        if (existing?.status === 'completed') continue;
        await step('capa rca', async () => {
          const r = existing ?? (await call('POST', `${QA}/rca`, {
            capa_id: capa.id, method: c.rca.method, problem_statement: b.problem_statement, root_cause: c.rca.root_cause,
            root_cause_code_id: codes.find((x) => (x.code_type ?? x.type) === 'root_cause' && x.code === c.rca.code)?.id ?? null,
            analysis: { whys: c.rca.whys },
          }));
          await call('POST', `${QA}/rca/${r.id}/complete`, {});
        });
      } else {
        const done = { 'start-investigation': ['open', 'draft'], 'plan-actions': ['investigating'] }[a];
        if (done && !done.includes(now.status)) continue;
        await step(`capa ${a}`, () => call('POST', `${QA}/capa/${capa.id}/${a}`, {}));
      }
    }
    if (c.completeFirst) {
      await step('complete capa action', async () => {
        const cur = await call('GET', `${QA}/capa/${capa.id}`);
        const first = (cur.actions ?? []).find((x) => x.action_type === 'containment' && x.status !== 'done');
        if (first) await call('POST', `${QA}/capa-actions/${first.id}/complete`, { notes: 'All four open lots on hold in QUAR; supplier notified by email.' });
      });
    }
    const cur = await call('GET', `${QA}/capa/${capa.id}`);
    console.log(`  + capa ${cur.capa_number ?? cur.number ?? ''} ${b.title}: ${cur.status}`);
  }

  console.log('\nQuality approval delegations');
  const other = members.find((m) => m.user_id !== USER_ID && m.status === 'active');
  if (other) {
    await whenEmpty('quality delegations', `${QA}/delegations`, async () => {
      const r = await step('quality delegation', () =>
        call('POST', `${QA}/delegations`, { delegate_user_id: other.user_id, site_id: plant.id, valid_from: day(10, 0), valid_to: day(24, 0), reason: 'Annual leave cover' }),
      );
      if (r) console.log('  + delegation to the QA approver for annual leave');
    });
  }
}

// =============================================================================================
console.log(failures.length ? `\nDone with ${failures.length} failed steps:\n - ${failures.join('\n - ')}` : '\nDone.');
