// Reader view-model. Pure: turns a verified package into rows. Spanish is taken ONLY from statements whose status is eligible.
import { spanishAllowed } from './packages.js';

export const SECTION_ORDER = ['SIGNAL', 'KOOROC', 'RUP', 'MISUSE', 'FIRST_AID', 'PRECAUTIONARY', 'PPE', 'ENV', 'PHYSCHEM', 'STORAGE'];
export const SOURCE_KEYS = { GUIDE_EXACT: 'source.guide', GUIDE_TEMPLATE: 'source.guide', OFFICIAL_LABEL: 'source.official', HUMAN: 'source.human' };

export function buildReader(pkg, { audioFor = () => null } = {}) {
  const rows = pkg.statements.map((s) => {
    const es = spanishAllowed(s.status) ? s.es : null; // the gate, applied again at the last moment
    return {
      id: s.id, section: s.section, route: s.route || null, en: s.en, es, status: s.status, page: s.page, bbox: s.bbox,
      sourceKey: es ? SOURCE_KEYS[s.source.kind] : null, source: es ? s.source : null, noTranslation: !es, audio: es ? audioFor(s) : null, synthetic: !!s.synthetic,
    };
  });
  const groups = [];
  for (const sec of [...SECTION_ORDER, ...new Set(rows.map((r) => r.section).filter((x) => !SECTION_ORDER.includes(x)))]) {
    const rs = rows.filter((r) => r.section === sec);
    if (rs.length) groups.push({ section: sec, rows: rs });
  }
  const banners = [];
  if (pkg.synthetic) banners.push('synthetic');
  if (pkg.label.complete === false) banners.push('incomplete');
  return {
    product: pkg.product, label: pkg.label, groups, banners, unreadablePages: pkg.label.unreadablePages || [],
    counts: { total: rows.length, withSpanish: rows.filter((r) => r.es).length, withoutSpanish: rows.filter((r) => !r.es).length },
    coverage: pkg.coverage, builtAt: pkg.builtAt, contentHash: pkg.contentHash,
  };
}
