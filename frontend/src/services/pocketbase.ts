import PocketBase, { ClientResponseError } from 'pocketbase';
import { matchListingsFipe, reportListingUnavailable } from './api';
import type { FipeMatchRequestItem, FipeMatchResult } from '../types/vehicle';

export const PB_CAR_COLLECTIONS = {
  CARROS: 'carros_temp',
  CARROS_HISTORY: 'carros_history',
  LISTINGS: 'car_listings',
  CRAWLER_RUNS: 'car_crawler_runs',
  CRAWLER_LOGS: 'car_crawler_logs',
  USER_CURATION: 'user_car_curation',
  ALERTS: 'car_alerts',
  ALERT_NOTIFICATIONS: 'car_alert_notifications',
  BLOCKED_REFS: 'car_blocked_refs',
  AVAILABILITY_REPORTS: 'car_availability_reports',
  VERIFICATION_QUEUE: 'car_verification_queue',
} as const;

export const STALE_VERIFICATION_DAYS = 3;

export const DEFAULT_POCKETBASE_URL =
  import.meta.env.VITE_POCKETBASE_URL?.trim().replace(/\/+$/, '') ||
  'https://pb.victorbernardes.dev';

const CAR_PREFS_STORAGE_KEY = 'fipex_car_prefs';
const REPORTER_FP_STORAGE_KEY = 'fipex_reporter_fp';

const LIST_CARD_FIELDS = [
  'id',
  'collectionId',
  'collectionName',
  'ref',
  'text_description',
  'id_listing',
  'images',
  'image_urls',
  'price',
  'year',
  'mileage_km',
  'brand',
  'model',
  'version',
  'transmission',
  'fuel',
  'color',
  'body_type',
  'engine_size',
  'is_turbo',
  'seller_type',
  'neighborhood',
  'city',
  'state',
  'fipe_price',
  'fipe_code',
  'fipe_brand',
  'fipe_model',
  'fipe_year',
  'fipe_ref_period',
  'fipe_diff_pct',
  'is_hidden',
  'notes',
  'first_seen_at',
  'last_seen_at',
  'published_at',
  'last_verified_at',
  'unavailable_reason',
  'unavailable_at',
  'unavailable_reports_count',
  'initial_price',
  'lowest_price',
  'highest_price',
  'price_changes_count',
  'last_price_change_at',
  'listing_status',
  'created',
  'updated',
].join(',');

export interface CarImage {
  fullUrl: string;
  thumbUrl: string;
  fallbackUrl?: string;
}

export interface LocalCarPref {
  favorite?: boolean;
  hidden?: boolean;
  notes?: string;
  ref?: string;
}

export type LocalCarPrefsMap = Record<string, LocalCarPref>;

export interface CarListingItem {
  id: string;
  ref: string;
  title: string;
  textDescription: string;
  portalName: string;
  idListing: string;
  price: number;
  year: number | null;
  manufactureYear: number | null;
  mileageKm: number | null;
  brand: string;
  model: string;
  version: string;
  transmission: string;
  fuel: string;
  color: string;
  bodyType: string;
  engineSize: string;
  isTurbo: boolean;
  sellerType: string;
  neighborhood: string;
  city: string;
  state: string;
  fipePricePortal: number | null;
  fipeMatch: FipeMatchResult | null;
  fipeReferenceValue: number | null;
  fipeDiffPct: number | null;
  fipeDiffValue: number | null;
  images: CarImage[];
  favorite: boolean;
  hidden: boolean;
  globallyHidden: boolean;
  notes: string;
  firstSeenAt: string;
  lastSeenAt: string;
  publishedAt: string;
  lastVerifiedAt: string;
  unavailableReason: string;
  unavailableAt: string;
  unavailableReportsCount: number;
  initialPrice: number | null;
  lowestPrice: number | null;
  highestPrice: number | null;
  priceChangesCount: number;
  lastPriceChangeAt: string;
  listingStatus: string;
  created: string;
  updated: string;
}

export type VisibilityMode = 'active' | 'favorites' | 'hidden' | 'all';
export type SortMode =
  | 'relevance'
  | 'newest'
  | 'published_desc'
  | 'price_asc'
  | 'price_desc'
  | 'km_asc'
  | 'fipe_discount_desc'
  | 'year_desc';

export type UnavailableReason = 'sold' | 'unavailable' | 'broken_link' | 'invalid';

export interface CarListQueryParams {
  page: number;
  perPage?: number;
  search?: string;
  city?: string;
  neighborhood?: string;
  portal?: string;
  brand?: string;
  motorizacao?: string;
  cambio?: string;
  litragem?: string;
  combustivel?: string;
  sellerType?: string;
  minPrice?: string;
  maxPrice?: string;
  minYear?: string;
  maxYear?: string;
  maxKm?: string;
  onlyBelowFipe?: boolean;
  exactYear?: number;
  exactFipeCode?: string;
  visibilityMode?: VisibilityMode;
  sortBy?: SortMode;
  userId?: string | null;
  isAdmin?: boolean;
  curationMap?: LocalCarPrefsMap;
}

export interface CarListPageResult {
  items: CarListingItem[];
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
}

export interface CarFacetsAndStats {
  totalActive: number;
  belowFipeCount: number;
  avgPrice: number;
  cities: string[];
  brands: string[];
  fuels: string[];
}

export const CAMBIO_FILTER_OPTIONS = [
  { value: 'todos', label: 'Todos' },
  { value: 'automatico_cvt', label: 'Automático & CVT' },
  { value: 'automatico', label: 'Automático' },
  { value: 'CVT', label: 'CVT' },
  { value: 'manual', label: 'Manual' },
] as const;

export function formatCambioLabel(cambio?: string): string {
  if (!cambio || cambio === 'todos') return 'Todos';
  const match = CAMBIO_FILTER_OPTIONS.find(
    (opt) => opt.value.toLowerCase() === cambio.toLowerCase(),
  );
  return match ? match.label : cambio;
}

const AUTOMATIC_TEXT_TERMS = [
  'transmission ~ "Automát"',
  'transmission ~ "Automatizado"',
  'text_description ~ " aut."',
  'text_description ~ " aut "',
  'text_description ~ "autom"',
  'text_description ~ "tiptr"',
  'text_description ~ "s-tronic"',
  'text_description ~ "s.tr"',
  'text_description ~ "dsg"',
  'text_description ~ "powershift"',
  'text_description ~ "dualogic"',
  'text_description ~ "i-motion"',
];

const CVT_TEXT_TERMS = [
  'transmission ~ "CVT"',
  'text_description ~ " cvt"',
  'text_description ~ "e-cvt"',
];

export function buildCambioFilterClause(
  pb: PocketBase,
  cambio?: string,
  includeFipeModel = true,
): string | null {
  if (!cambio || cambio === 'todos') return null;

  const autoTerms = includeFipeModel
    ? [
        ...AUTOMATIC_TEXT_TERMS,
        'fipe_model ~ " aut"',
        'fipe_model ~ "tiptr"',
        'fipe_model ~ "s-tronic"',
      ]
    : AUTOMATIC_TEXT_TERMS;

  const cvtTerms = includeFipeModel
    ? [...CVT_TEXT_TERMS, 'fipe_model ~ " cvt"', 'fipe_model ~ "e-cvt"']
    : CVT_TEXT_TERMS;

  if (cambio === 'automatico_cvt') {
    return `((${[...autoTerms, ...cvtTerms].join(' || ')}) && transmission !~ "Manual")`;
  }
  if (cambio === 'automatico') {
    return `((${autoTerms.join(' || ')}) && transmission !~ "Manual")`;
  }
  if (cambio === 'CVT') {
    return `((${cvtTerms.join(' || ')}) && transmission !~ "Manual")`;
  }
  if (cambio === 'manual') {
    const manualTerms = [
      'transmission ~ "Manual"',
      'text_description ~ " manual"',
      'text_description ~ " mec"',
    ];
    if (includeFipeModel) {
      manualTerms.push('fipe_model ~ " manual"', 'fipe_model ~ " mec"');
    }
    return `((${manualTerms.join(' || ')}) && transmission !~ "Automát" && transmission !~ "CVT" && transmission !~ "Automatizado")`;
  }
  return pb.filter('transmission ~ {:cambio}', { cambio });
}

export const DEFAULT_REGIONAL_CITIES = [
  'Joinville',
  'Curitiba',
  'Blumenau',
  'Jaraguá do Sul',
  'Florianópolis',
] as const;

export function mergeAndSortRegionalCities(
  observedCities: Iterable<string>,
): string[] {
  const cities = new Set<string>(DEFAULT_REGIONAL_CITIES);
  for (const city of observedCities) {
    const trimmed = city.trim();
    if (trimmed) cities.add(trimmed);
  }
  return [...cities].sort((a, b) => {
    const ia = (DEFAULT_REGIONAL_CITIES as readonly string[]).indexOf(a);
    const ib = (DEFAULT_REGIONAL_CITIES as readonly string[]).indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b, 'pt-BR');
  });
}

function safeStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage errors
  }
}

let sharedPocketBaseClient: PocketBase | null = null;

export function getPocketBaseClient(): PocketBase {
  if (!sharedPocketBaseClient) {
    const client = new PocketBase(DEFAULT_POCKETBASE_URL);
    client.autoCancellation(false);
    sharedPocketBaseClient = client;
  }
  return sharedPocketBaseClient;
}

export function createPocketBaseClient(url?: string): PocketBase {
  if (!url) {
    return getPocketBaseClient();
  }
  const client = new PocketBase(url.replace(/\/+$/, ''));
  client.autoCancellation(false);
  return client;
}

export function loadLocalCarPrefs(): LocalCarPrefsMap {
  const raw = safeStorageGet(CAR_PREFS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as LocalCarPrefsMap) : {};
  } catch {
    return {};
  }
}

export function saveLocalCarPrefs(prefs: LocalCarPrefsMap): void {
  safeStorageSet(CAR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
}

function getHttpStatus(err: unknown): number | undefined {
  if (err instanceof ClientResponseError) return err.status;
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

export function isRequestAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof ClientResponseError && err.isAbort) return true;
  if ('isAbort' in err && (err as { isAbort?: unknown }).isAbort === true) {
    return true;
  }
  return 'name' in err && (err as { name?: unknown }).name === 'AbortError';
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      }
    } catch {
      return [raw.trim()];
    }
  }
  return [];
}

function inferPortalFromUrl(ref: string): string {
  const lower = ref.toLowerCase();
  if (lower.includes('olx.com.br')) return 'OLX Carros';
  if (lower.includes('webmotors.com.br')) return 'Webmotors';
  return 'Outro portal';
}

function buildCarImages(pb: PocketBase, record: Record<string, unknown>): CarImage[] {
  const uploaded = parseStringArray(record.images);
  const remoteUrls = parseStringArray(record.image_urls).filter((u) => /^https?:\/\//i.test(u));

  if (uploaded.length > 0) {
    const fileRecord = {
      ...record,
      collectionName: toStringVal(record.collectionName) || PB_CAR_COLLECTIONS.CARROS,
    };

    const resolved = uploaded
      .map((filename, idx): CarImage | null => {
        const remoteFallback = remoteUrls[idx];
        if (/^https?:\/\//i.test(filename)) {
          return { fullUrl: filename, thumbUrl: filename, fallbackUrl: remoteFallback };
        }
        const fullUrl = pb.files.getURL(fileRecord as never, filename);
        const thumbUrl = pb.files.getURL(fileRecord as never, filename, { thumb: '480x360' });
        if (!fullUrl && !thumbUrl) return null;
        return {
          fullUrl: fullUrl || thumbUrl,
          thumbUrl: thumbUrl || fullUrl,
          ...(remoteFallback ? { fallbackUrl: remoteFallback } : {}),
        };
      })
      .filter((img): img is CarImage => img !== null && Boolean(img.fullUrl && img.thumbUrl));

    if (resolved.length > 0) {
      return resolved;
    }
  }

  return remoteUrls.map((url) => ({ fullUrl: url, thumbUrl: url }));
}

export function applyCarImageFallback(
  imgEl: HTMLImageElement,
  fallbackUrl?: string,
): void {
  if (fallbackUrl && imgEl.dataset.fallbackApplied !== '1' && imgEl.src !== fallbackUrl) {
    imgEl.dataset.fallbackApplied = '1';
    imgEl.src = fallbackUrl;
    return;
  }
  imgEl.style.display = 'none';
}

function toNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
}

function toSignedNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function toStringVal(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

const TURBO_TOKEN_REGEX =
  /\b(?:tb|(?:\d+)?tsi|(?:\d+)?tce|tgdi|t-?gdi|thp|tfsie?|t270|t200|ecoboost|turbo|biturbo|bi-tb|twinpower|tdi|cgi|kompressor)\b/i;

function inferCarSpecsFromText(text: string): {
  isTurbo: boolean;
  engineSize: string;
  transmission: string;
  fuel: string;
} {
  const lower = text.toLowerCase();
  const isTurbo = !/\bt\.flex\b/i.test(lower) && TURBO_TOKEN_REGEX.test(lower);
  const engineSize = text.match(/\b([1-6]\.[0-9])\b/)?.[1] ?? '';

  let transmission = '';
  if (/\b(?:e-?cvt|ecvt|cvt)\b/.test(lower)) {
    transmission = 'CVT';
  } else if (
    /\b(?:autom[aá]tic[oac]?s?|aut|autoshift|tiptronic|tiptr|dsg|s-?tronic|s\.tr|g-?tronic|steptronic|powershift|pdk|multitronic|geartronic|at\d?)\b/.test(
      lower,
    )
  ) {
    transmission = 'Automático';
  } else if (/\b(?:automatizado|imotion|i-motion|dualogic|easytronic)\b/.test(lower)) {
    transmission = 'Automatizado';
  } else if (/\b(?:manual|mec[aâ]nico|mec|mt\d?)\b/.test(lower)) {
    transmission = 'Manual';
  }

  let fuel = '';
  if (/\b(?:el[eé]trico|ev|bev)\b/.test(lower)) {
    fuel = 'Elétrico';
  } else if (/\b(?:h[ií]br[ií]do|hybrid|hib|phev|hev|mhev)\b/.test(lower)) {
    fuel = 'Híbrido';
  } else if (/\bflex\b/.test(lower)) {
    fuel = 'Flex';
  } else if (/\bdiesel\b/.test(lower)) {
    fuel = 'Diesel';
  } else if (/\b(?:gasolina|gas)\b/.test(lower)) {
    fuel = 'Gasolina';
  } else if (/\b(?:[aá]lcool|etanol)\b/.test(lower)) {
    fuel = 'Etanol';
  }

  return { isTurbo, engineSize, transmission, fuel };
}

export function mapCarRecord(
  pb: PocketBase,
  record: Record<string, unknown>,
  localPrefs: LocalCarPrefsMap,
  hiddenRefs?: Set<string>,
): CarListingItem {
  const id = String(record.id ?? '');
  const ref = toStringVal(record.ref);
  const idListingRaw = record.id_listing;
  const idListing = Array.isArray(idListingRaw)
    ? toStringVal(idListingRaw[0])
    : toStringVal(idListingRaw);

  const portalName = inferPortalFromUrl(ref);
  const title =
    toStringVal(record.text_description) ||
    [toStringVal(record.brand), toStringVal(record.model), toStringVal(record.version)]
      .filter(Boolean)
      .join(' ') ||
    'Veículo sem título';

  const price = toNumber(record.price) ?? 0;
  const year = toNumber(record.year);
  const mileageKm =
    typeof record.mileage_km === 'number' && record.mileage_km >= 0
      ? record.mileage_km
      : null;

  const fipePrice = toNumber(record.fipe_price);
  const fipeCode = toStringVal(record.fipe_code);
  const hasFipeMatch = Boolean(fipePrice && fipeCode && fipeCode !== 'N/A');

  const fipeMatch: FipeMatchResult | null = hasFipeMatch
    ? {
        codigo_fipe: fipeCode,
        nome_marca: toStringVal(record.fipe_brand) || toStringVal(record.brand),
        nome_modelo: toStringVal(record.fipe_model) || toStringVal(record.model),
        ano_modelo: toNumber(record.fipe_year) ?? year ?? 0,
        nome_combustivel: toStringVal(record.fuel) || null,
        valor: fipePrice!,
        valor_formatado: fipePrice!.toLocaleString('pt-BR', {
          style: 'currency',
          currency: 'BRL',
          maximumFractionDigits: 0,
        }),
        periodo_referencia: toStringVal(record.fipe_ref_period),
        confidence: 1,
      }
    : null;

  const storedDiffPct = toSignedNumber(record.fipe_diff_pct);
  const fipeDiffPct =
    fipePrice && price > 0
      ? storedDiffPct !== null && (storedDiffPct !== 0 || price === fipePrice)
        ? storedDiffPct
        : Math.round(((price - fipePrice) / fipePrice) * 1000) / 10
      : null;
  const fipeDiffValue = fipePrice && price > 0 ? price - fipePrice : null;

  const combinedText = `${title} ${toStringVal(record.version)} ${toStringVal(record.fipe_model)}`;
  const inferred = inferCarSpecsFromText(combinedText);
  const transmission = toStringVal(record.transmission) || inferred.transmission;
  const fuel = toStringVal(record.fuel) || inferred.fuel;
  const engineSize = toStringVal(record.engine_size) || inferred.engineSize;
  const isTurbo =
    (Boolean(record.is_turbo) && !/\bt\.flex\b/i.test(combinedText)) ||
    inferred.isTurbo;

  const pref = localPrefs[id];
  const globallyHidden = Boolean(record.is_hidden);
  const favorite = Boolean(pref?.favorite);
  const hidden =
    globallyHidden ||
    Boolean(pref?.hidden) ||
    (ref ? (hiddenRefs?.has(ref) ?? false) : false);
  const notes = pref?.notes ?? toStringVal(record.notes);

  return {
    id,
    ref,
    title,
    textDescription: toStringVal(record.text_description),
    portalName,
    idListing,
    price,
    year,
    manufactureYear: null,
    mileageKm,
    brand: toStringVal(record.brand),
    model: toStringVal(record.model),
    version: toStringVal(record.version),
    transmission,
    fuel,
    color: toStringVal(record.color),
    bodyType: toStringVal(record.body_type),
    engineSize,
    isTurbo,
    sellerType: toStringVal(record.seller_type),
    neighborhood: toStringVal(record.neighborhood),
    city: toStringVal(record.city),
    state: toStringVal(record.state) || 'SC',
    fipePricePortal: fipePrice,
    fipeMatch,
    fipeReferenceValue: fipePrice,
    fipeDiffPct,
    fipeDiffValue,
    images: buildCarImages(pb, record),
    favorite,
    hidden,
    globallyHidden,
    notes,
    firstSeenAt: toStringVal(record.first_seen_at) || toStringVal(record.created),
    lastSeenAt: toStringVal(record.last_seen_at) || toStringVal(record.updated),
    publishedAt: toStringVal(record.published_at),
    lastVerifiedAt: toStringVal(record.last_verified_at),
    unavailableReason: toStringVal(record.unavailable_reason),
    unavailableAt: toStringVal(record.unavailable_at),
    unavailableReportsCount:
      typeof record.unavailable_reports_count === 'number' &&
      Number.isFinite(record.unavailable_reports_count)
        ? record.unavailable_reports_count
        : 0,
    initialPrice: toNumber(record.initial_price),
    lowestPrice: toNumber(record.lowest_price),
    highestPrice: toNumber(record.highest_price),
    priceChangesCount:
      typeof record.price_changes_count === 'number' && Number.isFinite(record.price_changes_count)
        ? record.price_changes_count
        : 0,
    lastPriceChangeAt: toStringVal(record.last_price_change_at),
    listingStatus: toStringVal(record.listing_status) || 'active',
    created: toStringVal(record.created),
    updated: toStringVal(record.updated),
  };
}

const TURBO_DESC_TERMS = [
  'turbo',
  ' tb ',
  ' tsi',
  '200tsi',
  '250tsi',
  '350tsi',
  'tfsi',
  'tgdi',
  't-gdi',
  ' thp',
  't200',
  't270',
  ' tce',
  'ecoboost',
  'biturbo',
  'bi-tb',
  'twinpower',
  'kompressor',
  ' tdi',
  ' cgi',
];

const TURBO_FIPE_TERMS = ['turbo', ' tb ', ' tsi', 'tfsi'];

function buildTurboFilterClause(positive: boolean): string {
  if (positive) {
    const matches = [
      'is_turbo = true',
      ...TURBO_DESC_TERMS.map((t) => `text_description ~ "${t}"`),
      ...TURBO_FIPE_TERMS.map((t) => `fipe_model ~ "${t}"`),
    ];
    return `(text_description !~ "t.flex" && (${matches.join(' || ')}))`;
  }
  const exclusions = [
    '(is_turbo = false || text_description ~ "t.flex")',
    ...TURBO_DESC_TERMS.map((t) => `text_description !~ "${t}"`),
    ...TURBO_FIPE_TERMS.map((t) => `fipe_model !~ "${t}"`),
  ];
  return `(${exclusions.join(' && ')})`;
}

export function buildTokenizedSearchClauses(
  pb: PocketBase,
  search: string | undefined,
  fields: string[] = [
    'text_description',
    'brand',
    'model',
    'version',
    'neighborhood',
    'city',
    'fipe_code',
    'fipe_model',
    'transmission',
    'fuel',
  ],
  prefix = 'tk',
): string[] {
  const clauses: string[] = [];
  const tokens = (search ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);

  tokens.forEach((tok, idx) => {
    const num = Number(tok);
    if (/^\d{4}$/.test(tok) && num >= 1960 && num <= 2030) {
      clauses.push(
        pb.filter(`(year = {:${prefix}yr${idx}} || text_description ~ {:${prefix}${idx}})`, {
          [`${prefix}yr${idx}`]: num,
          [`${prefix}${idx}`]: tok,
        }),
      );
    } else {
      const ors = fields.map((f) => `${f} ~ {:${prefix}${idx}}`).join(' || ');
      clauses.push(pb.filter(`(${ors})`, { [`${prefix}${idx}`]: tok }));
    }
  });

  return clauses;
}

const ACTIVE_LISTING_FILTER = '(listing_status = "" || listing_status = "active") && is_hidden != true';

function collectHiddenIdsAndRefs(localPrefs: LocalCarPrefsMap): {
  hiddenIds: string[];
  hiddenRefs: string[];
  hiddenIdsSet: Set<string>;
  hiddenRefsSet: Set<string>;
} {
  const hiddenIds: string[] = [];
  const hiddenRefsSet = new Set<string>();
  const hiddenIdsSet = new Set<string>();

  for (const [id, p] of Object.entries(localPrefs)) {
    if (!p?.hidden) continue;
    hiddenIds.push(id);
    hiddenIdsSet.add(id);
    const ref = typeof p.ref === 'string' ? p.ref.trim() : '';
    if (ref) hiddenRefsSet.add(ref);
  }

  return {
    hiddenIds,
    hiddenRefs: [...hiddenRefsSet],
    hiddenIdsSet,
    hiddenRefsSet,
  };
}

function buildFilterExpression(
  pb: PocketBase,
  params: CarListQueryParams,
  localPrefs: LocalCarPrefsMap,
): { filter: string; shortCircuitEmpty: boolean } {
  const clauses: string[] = [];

  // Visibility filter + hide unavailable/expired/hidden listings in public 'active' tab
  const favEntries = Object.entries(localPrefs).filter(([, p]) => p.favorite && !p.hidden);
  const favIds = favEntries.map(([id]) => id);
  const favRefs = favEntries
    .map(([, p]) => (typeof p.ref === 'string' ? p.ref.trim() : ''))
    .filter(Boolean);
  const { hiddenIds, hiddenRefs } = collectHiddenIdsAndRefs(localPrefs);

  if (params.visibilityMode === 'favorites') {
    if (favIds.length === 0) return { filter: '', shortCircuitEmpty: true };
    const ors = [
      ...favIds.slice(0, 50).map((id, idx) => pb.filter(`id = {:fav${idx}}`, { [`fav${idx}`]: id })),
      ...favRefs
        .slice(0, 50)
        .map((ref, idx) => pb.filter(`ref = {:favr${idx}}`, { [`favr${idx}`]: ref })),
    ];
    clauses.push(`(${ors.join(' || ')})`);
  } else if (params.visibilityMode === 'hidden') {
    const ors = [
      ...hiddenIds.slice(0, 40).map((id, idx) => pb.filter(`id = {:hid${idx}}`, { [`hid${idx}`]: id })),
      ...hiddenRefs
        .slice(0, 40)
        .map((ref, idx) => pb.filter(`ref = {:hidr${idx}}`, { [`hidr${idx}`]: ref })),
    ];
    if (params.isAdmin) {
      ors.push('(is_hidden = true || listing_status = "hidden")');
    }
    if (ors.length === 0) return { filter: '', shortCircuitEmpty: true };
    clauses.push(`(${ors.join(' || ')})`);
  } else if (params.visibilityMode === 'active') {
    clauses.push(ACTIVE_LISTING_FILTER);
    for (const [idx, id] of hiddenIds.slice(0, 50).entries()) {
      clauses.push(pb.filter(`id != {:ex${idx}}`, { [`ex${idx}`]: id }));
    }
    for (const [idx, ref] of hiddenRefs.slice(0, 50).entries()) {
      clauses.push(pb.filter(`ref != {:exr${idx}}`, { [`exr${idx}`]: ref }));
    }
  }

  // City
  if (params.city && params.city !== 'todas') {
    clauses.push(pb.filter('city ~ {:city}', { city: params.city }));
  }

  // Neighborhood
  if (params.neighborhood?.trim()) {
    clauses.push(pb.filter('neighborhood ~ {:neighborhood}', { neighborhood: params.neighborhood.trim() }));
  }

  // Portal
  if (params.portal === 'OLX Carros') {
    clauses.push('ref ~ "olx.com.br"');
  } else if (params.portal === 'Webmotors') {
    clauses.push('ref ~ "webmotors.com.br"');
  }

  // Brand
  if (params.brand?.trim()) {
    clauses.push(
      pb.filter('(brand = {:brand} || fipe_brand ~ {:brand})', {
        brand: params.brand.trim(),
      }),
    );
  }

  // Motorizacao (Turbo / Aspirado)
  if (params.motorizacao === 'turbo') {
    clauses.push(buildTurboFilterClause(true));
  } else if (params.motorizacao === 'aspirado') {
    clauses.push(buildTurboFilterClause(false));
  }

  // Cambio
  const cambioClause = buildCambioFilterClause(pb, params.cambio, true);
  if (cambioClause) {
    clauses.push(cambioClause);
  }

  // Litragem
  if (params.litragem && params.litragem !== 'todos') {
    if (params.litragem === '2.0+') {
      clauses.push('(engine_size >= "2.0" && engine_size != "")');
    } else {
      clauses.push(
        pb.filter(
          '(engine_size = {:lit} || text_description ~ {:litSpaced} || fipe_model ~ {:litSpaced})',
          { lit: params.litragem, litSpaced: ` ${params.litragem} ` },
        ),
      );
    }
  }

  // Combustivel
  if (params.combustivel && params.combustivel !== 'todos') {
    const fuelVal = params.combustivel.trim();
    const lowFuel = fuelVal.toLowerCase();
    if (lowFuel === 'híbrido' || lowFuel === 'hibrido') {
      clauses.push(
        '(fuel ~ "Híbrido" || fuel ~ "Hibrido" || text_description ~ "híbrido" || text_description ~ "hibrido" || text_description ~ "hibrído" || text_description ~ "hybrid" || text_description ~ "(hib" || fipe_model ~ "híbrido" || fipe_model ~ "hibrído" || fipe_model ~ "hybrid" || fipe_model ~ "(hib")',
      );
    } else if (lowFuel === 'elétrico' || lowFuel === 'eletrico') {
      clauses.push(
        '(fuel ~ "Elétrico" || fuel ~ "Eletrico" || text_description ~ "elétrico" || text_description ~ "eletrico" || fipe_model ~ "elétrico" || fipe_model ~ "eletrico")',
      );
    } else if (lowFuel === 'etanol' || lowFuel === 'álcool' || lowFuel === 'alcool') {
      clauses.push(
        '(fuel ~ "Etanol" || fuel ~ "Álcool" || text_description ~ "etanol" || text_description ~ "álcool" || fipe_model ~ "álcool")',
      );
    } else {
      clauses.push(
        pb.filter('(fuel ~ {:fuel} || text_description ~ {:fuel} || fipe_model ~ {:fuel})', {
          fuel: fuelVal,
        }),
      );
    }
  }

  // Seller
  if (params.sellerType?.trim()) {
    clauses.push(pb.filter('seller_type = {:seller}', { seller: params.sellerType.trim() }));
  }

  // Price bounds
  const minP = Number((params.minPrice ?? '').replace(/[^\d]/g, '')) || 0;
  const maxP = Number((params.maxPrice ?? '').replace(/[^\d]/g, '')) || 0;
  if (minP > 0) clauses.push(pb.filter('price >= {:minP}', { minP }));
  if (maxP > 0) clauses.push(pb.filter('price > 0 && price <= {:maxP}', { maxP }));

  // Year bounds
  const minY = Number(params.minYear) || 0;
  const maxY = Number(params.maxYear) || 0;
  if (minY > 0) clauses.push(pb.filter('year >= {:minY}', { minY }));
  if (maxY > 0) clauses.push(pb.filter('year > 0 && year <= {:maxY}', { maxY }));

  // Exact FIPE context chips
  if (params.exactYear && params.exactYear > 0) {
    clauses.push(pb.filter('year = {:exYr}', { exYr: params.exactYear }));
  }
  if (params.exactFipeCode) {
    clauses.push(pb.filter('fipe_code = {:exFipe}', { exFipe: params.exactFipeCode }));
  }

  // Max km
  const maxK = Number((params.maxKm ?? '').replace(/[^\d]/g, '')) || 0;
  if (maxK > 0) clauses.push(pb.filter('mileage_km <= {:maxK}', { maxK }));

  // Below FIPE / FIPE discount sort
  if (params.onlyBelowFipe) {
    clauses.push('fipe_price > 0 && fipe_diff_pct <= 0');
  } else if (params.sortBy === 'fipe_discount_desc') {
    clauses.push('fipe_price > 0');
  }

  // Tokenized multi-word search
  clauses.push(...buildTokenizedSearchClauses(pb, params.search));

  return { filter: clauses.join(' && '), shortCircuitEmpty: false };
}

function resolveSortExpr(sortBy?: SortMode): string {
  switch (sortBy) {
    case 'published_desc':
      return '-published_at,-first_seen_at,-updated';
    case 'price_asc':
      return 'price,-updated';
    case 'price_desc':
      return '-price,-updated';
    case 'km_asc':
      return 'mileage_km,-updated';
    case 'year_desc':
      return '-year,-price';
    case 'fipe_discount_desc':
      return 'fipe_diff_pct,-updated';
    case 'relevance':
      return '-fipe_price,fipe_diff_pct,-updated';
    case 'newest':
    default:
      return '-updated';
  }
}

export async function fetchUserCurationMap(
  pb: PocketBase,
  userId: string,
): Promise<LocalCarPrefsMap> {
  if (!userId) return {};
  try {
    const records = await pb
      .collection(PB_CAR_COLLECTIONS.USER_CURATION)
      .getFullList<{
        carro_id?: string;
        car_ref?: string;
        is_favorite?: boolean;
        is_hidden?: boolean;
        notes?: string;
      }>({
        filter: pb.filter('user = {:uid}', { uid: userId }),
        fields: 'carro_id,car_ref,is_favorite,is_hidden,notes',
      });
    const map: LocalCarPrefsMap = {};
    for (const r of records) {
      if (!r.carro_id) continue;
      map[r.carro_id] = {
        favorite: Boolean(r.is_favorite),
        hidden: Boolean(r.is_hidden),
        notes: typeof r.notes === 'string' ? r.notes : '',
        ref: typeof r.car_ref === 'string' ? r.car_ref.trim() : '',
      };
    }
    return map;
  } catch {
    return {};
  }
}

export async function fetchPagedCarListings(
  pb: PocketBase,
  params: CarListQueryParams,
  signal?: AbortSignal,
): Promise<CarListPageResult> {
  const localPrefs = params.curationMap ?? loadLocalCarPrefs();
  const perPage = params.perPage ?? 24;
  const { filter, shortCircuitEmpty } = buildFilterExpression(pb, params, localPrefs);
  const { hiddenIdsSet, hiddenRefsSet } = collectHiddenIdsAndRefs(localPrefs);

  if (shortCircuitEmpty) {
    return { items: [], page: 1, perPage, totalItems: 0, totalPages: 1 };
  }

  const sort = resolveSortExpr(params.sortBy);
  const filterHiddenClientSide = (items: CarListingItem[]): CarListingItem[] => {
    if (params.visibilityMode !== 'active') return items;
    return items.filter(
      (item) =>
        !item.hidden &&
        !item.globallyHidden &&
        !hiddenIdsSet.has(item.id) &&
        (!item.ref || !hiddenRefsSet.has(item.ref)),
    );
  };

  try {
    const res = await pb
      .collection(PB_CAR_COLLECTIONS.CARROS)
      .getList<Record<string, unknown>>(params.page, perPage, {
        ...(filter ? { filter } : {}),
        sort,
        fields: LIST_CARD_FIELDS,
        ...(signal ? { signal } : {}),
      });

    return {
      items: filterHiddenClientSide(
        res.items.map((r) => mapCarRecord(pb, r, localPrefs, hiddenRefsSet)),
      ),
      page: res.page,
      perPage: res.perPage,
      totalItems: res.totalItems,
      totalPages: Math.max(1, res.totalPages),
    };
  } catch (err) {
    if (isRequestAbortError(err)) throw err;
    const status = getHttpStatus(err);
    if (status === 404) {
      return { items: [], page: 1, perPage, totalItems: 0, totalPages: 1 };
    }
    if (status === 400) {
      // Fallback if remote collection is still missing one of the new indexed fields
      const res = await pb
        .collection(PB_CAR_COLLECTIONS.CARROS)
        .getList<Record<string, unknown>>(params.page, perPage, {
          ...(filter ? { filter } : {}),
          sort: params.sortBy === 'published_desc' ? '-updated' : sort,
          fields:
            'id,collectionId,collectionName,ref,text_description,id_listing,images,image_urls,price,year,mileage_km,brand,model,version,transmission,fuel,color,body_type,seller_type,neighborhood,city,state,fipe_price,fipe_code,fipe_brand,fipe_model,fipe_year,fipe_ref_period,fipe_diff_pct,is_hidden,notes,created,updated',
          ...(signal ? { signal } : {}),
        });
      return {
        items: filterHiddenClientSide(
          res.items.map((r) => mapCarRecord(pb, r, localPrefs, hiddenRefsSet)),
        ),
        page: res.page,
        perPage: res.perPage,
        totalItems: res.totalItems,
        totalPages: Math.max(1, res.totalPages),
      };
    }
    throw err;
  }
}

export async function fetchCarFacetsAndStats(
  pb: PocketBase,
  cityFilter?: string,
  signal?: AbortSignal,
): Promise<CarFacetsAndStats> {
  const baseClauses = [ACTIVE_LISTING_FILTER];
  if (cityFilter && cityFilter !== 'todas') {
    baseClauses.push(pb.filter('city ~ {:city}', { city: cityFilter }));
  }
  const baseFilter = baseClauses.join(' && ');
  const belowFilter = `${baseFilter} && fipe_price > 0 && fipe_diff_pct <= 0`;

  const reqOpts = signal ? { signal } : {};
  const [totalRes, belowRes, sampleRes, citiesRes] = await Promise.all([
    pb
      .collection(PB_CAR_COLLECTIONS.CARROS)
      .getList(1, 1, {
        filter: baseFilter,
        fields: 'id',
        ...reqOpts,
      })
      .catch((err) => {
        if (isRequestAbortError(err)) throw err;
        return { totalItems: 0 };
      }),
    pb
      .collection(PB_CAR_COLLECTIONS.CARROS)
      .getList(1, 1, { filter: belowFilter, fields: 'id', ...reqOpts })
      .catch((err) => {
        if (isRequestAbortError(err)) throw err;
        return { totalItems: 0 };
      }),
    pb
      .collection(PB_CAR_COLLECTIONS.CARROS)
      .getList<Record<string, unknown>>(1, 400, {
        filter: baseFilter,
        fields: 'brand,fuel,price',
        ...reqOpts,
      })
      .catch((err) => {
        if (isRequestAbortError(err)) throw err;
        return { items: [] as Record<string, unknown>[] };
      }),
    pb
      .collection(PB_CAR_COLLECTIONS.CARROS)
      .getList<Record<string, unknown>>(1, 500, {
        filter: `${ACTIVE_LISTING_FILTER} && city != ""`,
        sort: '-updated',
        fields: 'city',
        ...reqOpts,
      })
      .then((res) => res.items)
      .catch((err) => {
        if (isRequestAbortError(err)) throw err;
        return [] as Record<string, unknown>[];
      }),
  ]);

  const observedCities: string[] = [];
  const brands = new Set<string>();
  const fuels = new Set<string>();
  let priceSum = 0;
  let priceCount = 0;

  for (const r of citiesRes) {
    const c = toStringVal(r.city);
    if (c) observedCities.push(c);
  }

  for (const r of sampleRes.items) {
    const b = toStringVal(r.brand);
    if (b) brands.add(b);
    const f = toStringVal(r.fuel);
    if (f) fuels.add(f);
    const p = toNumber(r.price);
    if (p) {
      priceSum += p;
      priceCount++;
    }
  }

  return {
    totalActive: totalRes.totalItems,
    belowFipeCount: belowRes.totalItems,
    avgPrice: priceCount > 0 ? priceSum / priceCount : 0,
    cities: mergeAndSortRegionalCities(observedCities),
    brands: [...brands].sort(),
    fuels: [...fuels].sort(),
  };
}

function parseFipeRefPeriodScore(period?: string | null): number | null {
  const match = (period ?? '').trim().match(/^(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const month = parseInt(match[1], 10);
  const year = parseInt(match[2], 10);
  if (!Number.isFinite(month) || !Number.isFinite(year) || month < 1 || month > 12) {
    return null;
  }
  return year * 100 + month;
}

function compareFipeRefPeriod(a?: string | null, b?: string | null): number {
  const scoreA = parseFipeRefPeriodScore(a);
  const scoreB = parseFipeRefPeriodScore(b);
  if (scoreA === null || scoreB === null) return 0;
  return scoreA - scoreB;
}

/**
 * Revalidates FIPE matches for a page of car listings against the live backend matcher,
 * preventing stale or mismatched PocketBase FIPE references from being displayed.
 */
export async function enrichCarsWithLiveFipe(
  items: CarListingItem[],
  signal?: AbortSignal,
): Promise<CarListingItem[]> {
  if (items.length === 0) return items;

  const candidates: FipeMatchRequestItem[] = items
    .filter((car) => car.year !== null && car.year > 0)
    .map((car) => ({
      id: car.id,
      brand: car.brand || undefined,
      model: car.model || undefined,
      version: car.version || undefined,
      year: car.year,
      fuel: car.fuel || undefined,
      transmission: car.transmission || undefined,
      title: car.textDescription || car.title,
    }));

  if (candidates.length === 0) return items;

  const res = await matchListingsFipe(candidates, signal);
  if (signal?.aborted || !res.dataset_available || Object.keys(res.matches).length === 0) {
    return items;
  }

  return items.map((car) => {
    const liveMatch = res.matches[car.id];
    if (!liveMatch || !(liveMatch.valor > 0)) return car;

    const shouldApply =
      !car.fipeMatch ||
      liveMatch.codigo_fipe !== car.fipeMatch.codigo_fipe ||
      compareFipeRefPeriod(liveMatch.periodo_referencia, car.fipeMatch.periodo_referencia) >= 0;

    if (!shouldApply) return car;

    const fipeReferenceValue = liveMatch.valor;
    const fipeDiffPct =
      car.price > 0
        ? Math.round(((car.price - fipeReferenceValue) / fipeReferenceValue) * 1000) / 10
        : null;
    const fipeDiffValue = car.price > 0 ? car.price - fipeReferenceValue : null;

    return {
      ...car,
      fipeMatch: liveMatch,
      fipeReferenceValue,
      fipeDiffPct,
      fipeDiffValue,
    };
  });
}

export function getOrCreateReporterFingerprint(): string {
  const existing = safeStorageGet(REPORTER_FP_STORAGE_KEY);
  if (existing && existing.trim()) return existing.trim();
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `fp-${crypto.randomUUID()}`
      : `fp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  safeStorageSet(REPORTER_FP_STORAGE_KEY, generated);
  return generated;
}

export async function updateCarCuration(
  pb: PocketBase,
  car: CarListingItem,
  patch: { favorite?: boolean; hidden?: boolean; notes?: string },
  userId?: string | null,
): Promise<LocalCarPref> {
  const nextPref: LocalCarPref = {
    favorite: patch.favorite ?? car.favorite,
    hidden: patch.hidden ?? car.hidden,
    notes: patch.notes ?? car.notes,
    ref: car.ref,
  };

  if (!userId) {
    const prefs = loadLocalCarPrefs();
    prefs[car.id] = nextPref;
    saveLocalCarPrefs(prefs);
    return nextPref;
  }

  try {
    const existing = await pb
      .collection(PB_CAR_COLLECTIONS.USER_CURATION)
      .getFirstListItem<{ id: string }>(
        pb.filter('user = {:uid} && carro_id = {:cid}', { uid: userId, cid: car.id }),
        { fields: 'id' },
      )
      .catch(() => null);

    const payload = {
      user: userId,
      carro_id: car.id,
      car_ref: car.ref,
      is_favorite: Boolean(nextPref.favorite),
      is_hidden: Boolean(nextPref.hidden),
      notes: nextPref.notes ?? '',
    };

    if (existing) {
      await pb.collection(PB_CAR_COLLECTIONS.USER_CURATION).update(existing.id, payload);
    } else {
      await pb.collection(PB_CAR_COLLECTIONS.USER_CURATION).create(payload);
    }
  } catch {
    // Fallback to localStorage if user_car_curation is not yet created on a remote PB
    const prefs = loadLocalCarPrefs();
    prefs[car.id] = nextPref;
    saveLocalCarPrefs(prefs);
  }

  return nextPref;
}

export async function upsertBlockedRefInPb(
  pb: PocketBase,
  ref: string,
  reason: string,
  carroId = '',
  createdBy = 'admin',
): Promise<void> {
  const clean = ref.trim();
  if (!clean) return;
  try {
    await pb.collection(PB_CAR_COLLECTIONS.BLOCKED_REFS).create({
      ref: clean,
      reason,
      carro_id: carroId,
      created_by: createdBy,
    });
  } catch {
    // Unique index conflict or missing remote collection -> safe no-op
  }
}

export async function removeBlockedRefInPb(pb: PocketBase, ref: string): Promise<void> {
  const clean = ref.trim();
  if (!clean) return;
  try {
    const items = await pb
      .collection(PB_CAR_COLLECTIONS.BLOCKED_REFS)
      .getFullList<{ id: string }>({
        filter: pb.filter('ref = {:ref}', { ref: clean }),
        fields: 'id',
      });
    for (const rec of items) {
      await pb.collection(PB_CAR_COLLECTIONS.BLOCKED_REFS).delete(rec.id);
    }
  } catch {
    // Non-critical fallback
  }
}

export async function setCarGlobalHidden(
  pb: PocketBase,
  car: CarListingItem,
  hidden: boolean,
  userId?: string | null,
): Promise<LocalCarPref> {
  await pb.collection(PB_CAR_COLLECTIONS.CARROS).update(car.id, {
    is_hidden: hidden,
    listing_status: hidden ? 'hidden' : 'active',
  });

  if (hidden) {
    await upsertBlockedRefInPb(pb, car.ref, 'hidden', car.id, userId || 'admin');
  } else {
    await removeBlockedRefInPb(pb, car.ref);
  }

  return updateCarCuration(pb, car, { hidden }, userId);
}

export interface SubmitUnavailableReportResult {
  outcome: 'deactivated' | 'queued';
  message: string;
  hiddenForUser?: boolean;
}

export async function submitUnavailableReport(
  pb: PocketBase,
  car: CarListingItem,
  reason: UnavailableReason,
  opts: { isAdmin: boolean; userId?: string | null },
): Promise<SubmitUnavailableReportResult> {
  const nowIso = new Date().toISOString();

  if (opts.isAdmin) {
    const targetStatus = reason === 'sold' ? 'sold' : 'unavailable';
    await pb.collection(PB_CAR_COLLECTIONS.CARROS).update(car.id, {
      listing_status: targetStatus,
      unavailable_reason: reason,
      unavailable_at: nowIso,
      last_verified_at: nowIso,
    });
    await upsertBlockedRefInPb(pb, car.ref, reason, car.id, opts.userId || 'admin');
    try {
      await pb.collection(PB_CAR_COLLECTIONS.AVAILABILITY_REPORTS).create({
        carro_id: car.id,
        car_ref: car.ref,
        car_title: car.title,
        reason,
        reporter_user: opts.userId ?? '',
        reporter_fingerprint: getOrCreateReporterFingerprint(),
        dedup_key: `${car.id}::admin::${opts.userId || 'admin'}`,
        status: 'confirmed_unavailable',
        verification_result: 'admin_marked',
        verified_at: nowIso,
      });
    } catch {
      // Ignore duplicate report or missing collection
    }
    return {
      outcome: 'deactivated',
      message: 'Anúncio marcado como indisponível e bloqueado para o crawler.',
    };
  }

  const fingerprint = getOrCreateReporterFingerprint();
  const res = await reportListingUnavailable({
    carro_id: car.id,
    car_ref: car.ref,
    car_title: car.title,
    reason,
    reporter_fingerprint: fingerprint,
    reporter_user: opts.userId ?? '',
  });

  if (res.action === 'deactivated') {
    return {
      outcome: 'deactivated',
      message: 'Confirmamos que este anúncio não está mais ativo e ele foi removido da listagem.',
    };
  }

  if (res.action === 'check_only' || !res.report_saved) {
    const reporterKey = (opts.userId || fingerprint).trim();
    try {
      await pb.collection(PB_CAR_COLLECTIONS.AVAILABILITY_REPORTS).create({
        carro_id: car.id,
        car_ref: car.ref,
        car_title: car.title,
        reason,
        reporter_user: opts.userId ?? '',
        reporter_fingerprint: fingerprint,
        dedup_key: `${car.id}::${reporterKey}`,
        status: 'pending',
        verification_result: res.url_status,
        verified_at: '',
      });
    } catch {
      // Duplicate or missing collection -> continue hiding locally
    }
  }

  await updateCarCuration(pb, car, { hidden: true }, opts.userId);
  return {
    outcome: 'queued',
    hiddenForUser: true,
    message:
      'Aviso registrado e anúncio ocultado para você. O crawler verificará a URL automaticamente.',
  };
}
