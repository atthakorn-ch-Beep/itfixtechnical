import { Router } from 'express';
import type { Request, Response } from 'express';
import { resolveAreaName, THAI_AREAS } from '../../src/shared/srs.ts';
import { store } from '../store.ts';

const router = Router();
export { router as masterRouter };

router.get('/api/v1/master/equipment-types', (_req: Request, res: Response) => {
  res.json({ items: store.equipmentTypes.filter((e) => e.active) });
});

router.get('/api/v1/master/symptoms', (req: Request, res: Response) => {
  const eqId = typeof req.query.equipmentTypeId === 'string' ? req.query.equipmentTypeId : undefined;
  const items = store.symptoms.filter((s) => s.active && (!eqId || s.equipment_type_id === eqId));
  res.json({ items });
});

router.get('/api/v1/master/service-areas', (_req: Request, res: Response) => {
  const items = store.serviceAreas
    .filter((a) => a.active)
    .map((a) => ({
      ...a,
      center_name: store.centers.find((c) => c.center_id === a.center_id)?.center_name ?? a.center_id,
      area_name: resolveAreaName(a.province_code, a.district_code, a.subdistrict_code),
    }));
  res.json({ items });
});

router.get('/api/v1/master/thai-areas', (_req: Request, res: Response) => {
  res.json({ provinces: THAI_AREAS });
});
