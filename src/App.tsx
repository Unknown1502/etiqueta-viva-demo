import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { CatalogIndex, CatalogProduct, PackageLabel, PackageSource, ProductPackage, QueueItem, SavedDocument, SavedPackage, SourceDocument, StatementEvidence, TranslationStatus } from './types';
import { I8_NOTICE, message, type MessageKey, type UiLanguage } from './i18n';
import { buildCatalogIndex, relationshipVia, searchCatalog, type SearchHit, type SearchResult } from './lib/catalog';
import { confirmIdentity, idleSession, newestLabel, propose, type IdentitySession } from './lib/identity';
import { PackageStore, packageKey } from './lib/package-store';
import { renderGuard, reviewerOnlyDocument, workerMayOpenContainer, type RenderedStatement } from './lib/package';
import { displayText, unverifiedGlyphs } from './lib/display';
import { missingReason, type MissingReason } from './lib/reason';
import { parseRoute, productUrl, readerUrl, type Route } from './lib/route';
import { downloadProduct, labelStaleness, refreshCatalog, retryQueued, type DownloadProgress } from './lib/sync';

const DATA_URL = new URL('./data/index.json', window.location.href).toString();
const DATA_BASE = new URL('./data/', window.location.href).toString();
const LIMITATIONS_KEY = 'ev-limitations-accepted-v1';
const LANGUAGE_KEY = 'ev-ui-language-v1';
const REASON_KEY: Readonly<Record<MissingReason, MessageKey>> = {
  PENDING_HUMAN_REVIEW: 'reason.PENDING_HUMAN_REVIEW', OCR_REQUIRED: 'reason.OCR_REQUIRED', NOT_IN_SOURCE: 'reason.NOT_IN_SOURCE',
};

/** The remembered UI language (D-14). Browser storage can be missing or blocked; then the default (Spanish) applies. */
function readLanguage(): UiLanguage {
  try { return localStorage.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'es'; } catch { return 'es'; }
}
function writeLanguage(language: UiLanguage): void {
  try { localStorage.setItem(LANGUAGE_KEY, language); } catch { /* not remembered; the choice still applies to this session */ }
}

/** Display text for a package status in the source details (D-12): a localised label, never the internal enum name. */
const STATUS_KEY: Readonly<Record<TranslationStatus, MessageKey>> = {
  VERIFIED_OFFICIAL_LABEL: 'source.official', VERIFIED_GUIDE_EXACT: 'source.guide', VERIFIED_GUIDE_TEMPLATE: 'status.VERIFIED_GUIDE_TEMPLATE',
  HUMAN_REVIEWED: 'source.human', PENDING_REVIEW: 'reason.PENDING_HUMAN_REVIEW', UNAVAILABLE: 'status.UNAVAILABLE', AMBIGUOUS: 'status.AMBIGUOUS',
  REJECTED: 'status.REJECTED', STALE_VERSION: 'status.STALE_VERSION',
};
const PHASE_KEY: Readonly<Record<DownloadProgress['phase'], MessageKey>> = {
  PACKAGE: 'saved.phase.PACKAGE', DOCUMENT: 'saved.phase.DOCUMENT', EVIDENCE: 'saved.phase.EVIDENCE',
};

/** Progress line in the UI language: "<downloading> · <phase> · <file n of N>" once the overall file count is known, otherwise this file's percentage. */
export function progressLine(language: UiLanguage, progress: DownloadProgress): string {
  const t = (key: MessageKey): string => message(language, key);
  const head = `${t('saved.progress')} · ${t(PHASE_KEY[progress.phase])}`;
  if (progress.fileCount !== null) return `${head} · ${t('saved.file').replace('{done}', String(progress.fileNumber)).replace('{total}', String(progress.fileCount))}`;
  return progress.total === null ? head : `${head} ${Math.min(100, Math.round(100 * progress.loaded / progress.total))}%`;
}

/** The user-started retry of a pending download: which item was last tried, whether a transfer is running, and how it ended. */
interface RetryState {
  readonly key: string | null;
  readonly busy: boolean;
  readonly progress: DownloadProgress | null;
  readonly error: MessageKey | null;
}
const NO_RETRY: RetryState = { key: null, busy: false, progress: null, error: null };

/** D-17: "no connection" only when the device is offline; any other failed transfer says the download failed. */
function networkFailureKey(): MessageKey {
  return navigator.onLine ? 'save.failed' : 'save.network';
}

function ReasonChip({ language, reason }: { readonly language: UiLanguage; readonly reason: MissingReason }) {
  return <span class="chip" data-reason={reason} lang={language}>{message(language, REASON_KEY[reason])}</span>;
}

/** Fill the `{range}` placeholder of a UI string with a physical page range taken from package data. */
function withRange(text: string, range: readonly [number, number]): string {
  return text.replace('{range}', `${range[0]}–${range[1]}`);
}

/** A source-provided calendar date (ISO yyyy-mm-dd) in words for the UI language. The ISO value is shown next to it. */
function sourceDate(iso: string, language: UiLanguage): string {
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(language === 'es' ? 'es' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
}

/** A SHA-256 value, always shown in full. It wraps inside its card on narrow screens instead of running past the edge. */
function Hash({ value }: { readonly value: string }) {
  return <code class="hash" data-hash={value}>{value}</code>;
}

/** A source-document kind as recorded in the package (data, not UI text), for example "BILINGUAL SUPPLEMENTAL MATERIAL". */
function documentKind(document: Pick<SourceDocument, 'kind'>): string {
  return document.kind.replaceAll('_', ' ');
}

interface StatementSourceProps {
  readonly language: UiLanguage;
  readonly document: SourceDocument | null;
  readonly label: PackageLabel;
  readonly page: number;
}

/** Which document a statement comes from: the kind, date and ID of the source document named by its validated evidence (for
 *  Paraquat, the 2018-08-31 bilingual supplement, never the 2022 main label). A statement without evidence names the label file,
 *  the most specific source its package records. */
function StatementSource({ language, document, label, page }: StatementSourceProps) {
  const t = (key: MessageKey): string => message(language, key);
  if (document === null) {
    return <p class="row-source" data-source-document={label.labelFileId} data-source-date={label.acceptedDate ?? undefined}>
      {t('evidence.document')}: <strong>{label.labelFileId}{label.acceptedDate !== null ? ` · ${label.acceptedDate}` : ''}</strong> · {t('reader.page')} {page}</p>;
  }
  return <p class="row-source" data-source-document={document.documentId} data-source-date={document.documentDate}>
    {t('evidence.document')}: <strong>{documentKind(document)} · {document.documentDate}</strong> · <span class="source-id">{document.documentId}</span> · {t('reader.page')} {page}</p>;
}

function useHashRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const changed = (): void => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  return route;
}

function useOnline(): boolean {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const yes = (): void => setOnline(true);
    const no = (): void => setOnline(false);
    window.addEventListener('online', yes); window.addEventListener('offline', no);
    return () => { window.removeEventListener('online', yes); window.removeEventListener('offline', no); };
  }, []);
  return online;
}

interface FrameProps {
  readonly language: UiLanguage;
  readonly setLanguage: (language: UiLanguage) => void;
  readonly online: boolean;
  readonly children: ComponentChildren;
}

function Frame({ language, setLanguage, online, children }: FrameProps) {
  const t = (key: MessageKey): string => message(language, key);
  return <>
    <header class="top"><a class="brand" href="#/">{t('app.title')}</a><button class="lang" type="button" onClick={() => setLanguage(language === 'es' ? 'en' : 'es')}>{t('lang.toggle')}</button></header>
    <div class={`connection ${online ? 'online' : 'offline'}`} role="status">{t(online ? 'online' : 'offline')} · {t('offline.testing')}</div>
    <main>{children}</main>
    <footer><p>{t('legal')}</p><p>{t('rei.note')}</p></footer>
  </>;
}

/** LOADING: no verified catalog yet and a fetch is in progress. READY: a hash-verified catalog (fresh or from IndexedDB).
 *  UNAVAILABLE: the fetch failed and no verified catalog was ever stored on this device. */
type CatalogState = 'LOADING' | 'READY' | 'UNAVAILABLE';

interface HomeProps {
  readonly language: UiLanguage;
  readonly catalog: CatalogIndex | null;
  readonly catalogState: CatalogState;
  readonly saved: readonly SavedPackage[];
  readonly onRemove: (key: string) => Promise<void>;
  /** Downloads that failed and are waiting for the user (D-09). They never restart by themselves. */
  readonly pending: readonly QueueItem[];
  readonly retry: RetryState;
  readonly onRetry: (key: string) => Promise<void>;
  readonly onCancel: (key: string) => Promise<void>;
}

function Home({ language, catalog, catalogState, saved, onRemove, pending, retry, onRetry, onCancel }: HomeProps) {
  const t = (key: MessageKey): string => message(language, key);
  const searchIndex = useMemo(() => catalog === null ? null : buildCatalogIndex(catalog), [catalog]);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult>({ kind: 'EMPTY', results: [] });
  const run = (): void => setResult(searchIndex === null ? { kind: 'NOT_FOUND', results: [] } : searchCatalog(searchIndex, query));
  const resultMessage = result.kind === 'INVALID' ? 'search.invalid' : result.kind === 'SLN_UNSUPPORTED' ? 'search.sln' : result.kind === 'NOT_FOUND' ? 'search.none' : null;
  return <>
    <h1>{t('app.tagline')}</h1>
    <form onSubmit={(event) => { event.preventDefault(); run(); }}>
      <label for="product-search">{t('search.label')}</label>
      <input id="product-search" type="search" value={query} onInput={(event) => setQuery(event.currentTarget.value)} autoComplete="off" inputMode="search" />
      <button class="primary" type="submit" disabled={searchIndex === null}>{t('search.button')}</button>
    </form>
    {catalogState === 'UNAVAILABLE' && <p class="banner warn" role="status" data-catalog="UNAVAILABLE">{t('catalog.unavailable')}</p>}
    {result.kind === 'AMBIGUOUS' && <p class="banner warn" role="alert">{t('search.ambiguous')}</p>}
    {resultMessage !== null && <p class="muted" role="status">{t(resultMessage)}</p>}
    {result.results.length > 0 && <section aria-labelledby="results-title"><h2 id="results-title">{t('search.results')}</h2><ul class="list">{result.results.map((hit) =>
      <li key={hit.product.productId} data-match={hit.match}>
        <a href={productUrl(hit.product.productId, hit.match === 'TRANSFER' || hit.match === 'OLD_REGISTRATION' || hit.match === 'UNVERIFIED_ALIAS' ? hit.matchedOn : undefined)}>{hit.product.name}</a>
        <span class="muted"> EPA {hit.product.productId}<br />{hit.product.registrant}</span><RelationLine language={language} hit={hit} /></li>)}</ul></section>}
    <details><summary>{t('ocr.title')}</summary><p class="muted">{t('ocr.manual')}</p></details>
    {pending.length > 0 && <section aria-labelledby="pending-title" data-pending-downloads><h2 id="pending-title">{t('pending.title')}</h2><ul class="list">{pending.map((item) =>
      <li key={item.key} data-pending={item.key}>{catalog?.products.find((product) => product.productId === item.productId)?.name ?? item.productId}
        <span class="muted"> EPA {item.productId} · {item.labelFileId}</span><p class="muted">{t('pending.body')}</p>
        {retry.key === item.key && retry.busy && retry.progress !== null && <p role="status">{progressLine(language, retry.progress)}</p>}
        {retry.key === item.key && !retry.busy && retry.error !== null && <p class="err" role="alert">{t(retry.error)}</p>}
        <button type="button" disabled={retry.busy || catalog === null} onClick={() => void onRetry(item.key)}>{t('pending.retry')}</button>{' '}
        <button type="button" disabled={retry.busy && retry.key === item.key} onClick={() => void onCancel(item.key)}>{t('pending.cancel')}</button></li>)}</ul></section>}
    <section aria-labelledby="saved-title"><h2 id="saved-title">{t('saved.title')}</h2>{saved.length === 0 ? <p class="muted">{t('saved.none')}</p> : <ul class="list">{saved.map((item) =>
      <li key={item.key}><a href={productUrl(item.productId)}>{item.productName}</a><span class="muted"> EPA {item.productId} · {item.labelFileId}</span> <button type="button" onClick={() => void onRemove(item.key)}>{t('saved.remove')}</button></li>)}</ul>}</section>
  </>;
}

/** Search result line that names the relationship type; a related number is never shown as the product's own registration. */
function RelationLine({ language, hit }: { readonly language: UiLanguage; readonly hit: SearchHit }) {
  const t = (key: MessageKey): string => message(language, key);
  const rel = hit.relationship;
  if (hit.match === 'TRANSFER' && rel?.type === 'TRANSFER') return <p class="relation" data-relation="TRANSFER"><strong>{rel.fromRegNo} → {rel.toRegNo}</strong> · {t('rel.transfer.title')}</p>;
  if (hit.match === 'OLD_REGISTRATION' && rel?.type === 'OLD_REGISTRATION') return <p class="relation" data-relation="OLD_REGISTRATION">{rel.regNo} · {t('rel.old.title')} · EPA {rel.ofRegNo}</p>;
  if (hit.match === 'UNVERIFIED_ALIAS') return <p class="relation" data-relation="UNVERIFIED_ALIAS">{hit.matchedOn} · {t('rel.unverified.title')}</p>;
  if (hit.match === 'BRAND' && rel?.type === 'ALTERNATE_BRAND') return <p class="relation" data-relation="ALTERNATE_BRAND">«{rel.name}» · {t('rel.brand')} {hit.product.name} (EPA {rel.regNo})</p>;
  return null;
}

function RelationshipBanner({ language, via, related }: { readonly language: UiLanguage; readonly via: string; readonly related: NonNullable<ReturnType<typeof relationshipVia>> }) {
  const t = (key: MessageKey): string => message(language, key);
  const rel = related.relationship;
  if (related.match === 'TRANSFER' && rel?.type === 'TRANSFER') return <section class="banner warn relationship" role="alert" data-relation="TRANSFER">
    <p class="big"><strong>{rel.fromRegNo} → {rel.toRegNo}</strong></p><p>{t('rel.transfer.title')}. {t('rel.transfer.body')}</p>
    <p data-transfer-date={rel.transferDateStatus}>{rel.transferDate !== null
      ? `${t('rel.transfer.date')} (${t('rel.transfer.dateSource')}): ${sourceDate(rel.transferDate, language)} · ${rel.transferDate}` : t('rel.transfer.dateUnavailable')}</p>
    {rel.previousCompany !== null && <p>{t('rel.transfer.from')}: {rel.previousCompany}</p>}<p>{t('rel.version')}</p></section>;
  if (related.match === 'OLD_REGISTRATION' && rel?.type === 'OLD_REGISTRATION') return <section class="banner warn relationship" role="alert" data-relation="OLD_REGISTRATION">
    <p class="big"><strong>{rel.regNo}</strong> · EPA {rel.ofRegNo}</p><p>{t('rel.old.title')}. {t('rel.old.body')}</p><p>{t('rel.version')}</p></section>;
  return <section class="banner warn relationship" role="alert" data-relation="UNVERIFIED_ALIAS"><p class="big"><strong>{via}</strong></p>
    <p>{t('rel.unverified.title')}. {t('rel.unverified.body')}</p></section>;
}

interface ProductProps {
  readonly language: UiLanguage;
  readonly product: CatalogProduct;
  readonly source: 'SEARCH' | 'QR';
  readonly via: string | null;
  readonly store: PackageStore;
  readonly onSaved: () => Promise<void>;
  readonly setIdentity: (identity: IdentitySession) => void;
}

export function ProductConfirmation({ language, product, source, via, store, onSaved, setIdentity }: ProductProps) {
  const t = (key: MessageKey): string => message(language, key);
  const latest = newestLabel(product.labels);
  const related = relationshipVia(product, via);
  const brands = (product.relationships ?? []).filter((rel) => rel.type === 'ALTERNATE_BRAND');
  const [labelId, setLabelId] = useState(latest?.labelFileId ?? '');
  const [sameName, setSameName] = useState(false); const [sameRegNo, setSameRegNo] = useState(false);
  const [relationshipAck, setRelationshipAck] = useState(false);
  const [error, setError] = useState(''); const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [working, setWorking] = useState(false);
  const submit = async (): Promise<void> => {
    const proposal = propose(idleSession(), product, source, related === null || via === null ? null : { regNo: via, match: related.match });
    const confirmation = confirmIdentity(proposal, { userConfirmed: true, labelFileId: labelId, sameName, sameRegNo, relationshipAcknowledged: relationshipAck },
      new Date().toISOString());
    if (!confirmation.ok) { setError(t('identity.warn')); return; }
    const label = product.labels.find((candidate) => candidate.labelFileId === labelId);
    if (label === undefined) { setError(t('identity.warn')); return; }
    setWorking(true); setIdentity(confirmation.session);
    const saved = await store.readVerified(packageKey(product.productId, label.labelFileId));
    if (!saved.ok) {
      const result = await downloadProduct(store, product, label, DATA_BASE, setProgress);
      if (!result.ok) {
        setProgress(null);   // F-01: no stale "Descargando ..." line next to the failure message
        setWorking(false);
        setError(t(result.reason === 'NETWORK' ? networkFailureKey() : result.reason === 'QUOTA' ? 'save.quota' : 'save.integrity'));
        await onSaved();     // F-01: a queued (retryable) download appears on the home screen without a reload; it is never retried automatically (D-09)
        return;
      }
      await onSaved();
    }
    window.location.hash = readerUrl(product.productId, label.labelFileId);
  };
  // The banner comes from the selected label's own package counts, not from a product number (D-05).
  const awaitingReview = product.labels.find((candidate) => candidate.labelFileId === labelId)?.coverage.awaitingReview.count ?? 0;
  return <>
    <a class="back" href="#/">{t('reader.back')}</a><h1>{t('identity.title')}</h1><p class="banner warn" role="alert">{t('identity.warn')}</p>
    {related !== null && via !== null && <RelationshipBanner language={language} via={via} related={related} />}
    <div class="card"><p class="big">{product.name}</p><p>EPA {product.productId}</p><p class="muted">{product.registrant}</p>
      {(product.signalWord !== undefined || product.restrictedUse === true) && <div class="warning-facts" data-product-warning>
        {product.signalWord !== undefined && <p class="signal-word" data-signal-word>{t('product.signal')}: <strong>{product.signalWord}</strong></p>}
        {product.restrictedUse === true && <p class="restricted-use" data-restricted-use><strong>{t('product.restricted')}</strong></p>}</div>}
      <dl class="facts">{product.status !== undefined && <><dt>{t('product.status')}</dt><dd>{product.status}</dd></>}
        {product.decisionNumber !== undefined && <><dt>{t('product.decision')}</dt><dd>{product.decisionNumber}</dd></>}
        {brands.length > 0 && <><dt>{t('rel.brands')}</dt><dd data-relation="ALTERNATE_BRAND">{brands.map((rel) => rel.type === 'ALTERNATE_BRAND'
          ? `${rel.name}${rel.brandStatus === 'INACTIVE' ? ` (${t('rel.inactive')})` : ''}` : '').join(' · ')}</dd></>}</dl>
      {product.dataMode === 'PREBUILT_STATIC' && <p class="banner info">{t('product.prebuilt')} {t('product.refreshed')}: {product.lastRefreshedAt ?? '?'}</p>}
      {awaitingReview > 0 && <p class="banner warn" data-awaiting-review={awaitingReview}>{t('product.pending').replace('{count}', String(awaitingReview))}</p>}
      {product.extractionStatus === 'OCR_OR_PAGE_IMAGE_REVIEW_REQUIRED' && <p class="banner warn">{t('product.ocr')}</p>}
    </div>
    <label for="label-version">{t('identity.version')}</label>
    <select id="label-version" value={labelId} onChange={(event) => setLabelId(event.currentTarget.value)}>{[...product.labels].sort((a, b) => (b.acceptedDate ?? '').localeCompare(a.acceptedDate ?? '')).map((label) =>
      <option value={label.labelFileId} key={label.labelFileId}>{label.acceptedDate ?? '?'} · {label.labelFileId}{label.labelFileId === latest?.labelFileId ? ` (${t('identity.latest')})` : ''}</option>)}</select>
    <label class="chk"><input type="checkbox" checked={sameName} onChange={(event) => setSameName(event.currentTarget.checked)} />{t('identity.name')}</label>
    <label class="chk"><input type="checkbox" checked={sameRegNo} onChange={(event) => setSameRegNo(event.currentTarget.checked)} />
      {related !== null && via !== null ? `${t('identity.regnoVia')} ${via}` : t('identity.regno')}</label>
    {related !== null && <label class="chk" data-relationship-ack={related.match}><input type="checkbox" checked={relationshipAck}
      onChange={(event) => setRelationshipAck(event.currentTarget.checked)} />{t('identity.relationship')}</label>}
    {progress !== null && <p role="status">{progressLine(language, progress)}</p>}
    {error && <p class="err" role="alert">{error}</p>}
    <button class="primary" type="button" disabled={working} onClick={() => void submit()}>{t('identity.confirm')}</button>
    {product.sourceDocuments !== undefined && <details class="card sources" data-source-documents><summary>{t('product.sources')}</summary>{product.sourceDocuments.map((document) =>
      <article key={document.documentId} class="source-document" data-source-document={document.documentId}><h3>{documentKind(document)}</h3>
        <p>{document.documentDate} · {t('reader.page')} {document.pageRange[0]}–{document.pageRange[1]}</p>
        <p class="muted source-id">{document.documentId}</p>
        {document.approvalNotationDate !== undefined && <p>{t('product.notation')}: {document.approvalNotationDate}</p>}
        <p class="muted">{t('evidence.container')} SHA-256 <Hash value={document.containerSha256} /></p>
        {document.pageContentDigest !== undefined && <p class="muted" data-page-digest={document.documentId}>{t('source.digest')}: <Hash value={document.pageContentDigest.sha256} /></p>}
        <p>{document.provenanceNote}</p>
        {document.derivedExtract !== undefined && !reviewerOnlyDocument(document)
          // A derived page-range extract is offered instead of the container PDF; the container (and the EPA URL that serves it) is not linked.
          ? <div data-derived-extract={document.documentId}><p class="banner info">{withRange(t('source.derived'), document.derivedExtract.pageRange)}</p>
              <p class="muted">{t('source.derivedFile')} SHA-256 <Hash value={document.derivedExtract.sha256} /></p><p>{t('source.derivedAfterSave')}</p>
              {!workerMayOpenContainer(document.containerSha256, product.sourceDocuments)
                && <p class="banner info" data-source-restricted={document.documentId}>{t('source.compositeWithheld')}</p>}</div>
          : workerMayOpenContainer(document.containerSha256, product.sourceDocuments)
            ? <a href={document.sourceUrl} target="_blank" rel="noreferrer" data-source-link={document.documentId}>{t('reader.original')}</a>
            : <p class="banner info" data-source-restricted={document.documentId}>{t(reviewerOnlyDocument(document) ? 'source.reviewerOnly' : 'source.sharedContainer')}</p>}
        {document.kind === 'BILINGUAL_SUPPLEMENTAL_MATERIAL' && <p class="banner warn">{t('product.supplement')}</p>}</article>)}</details>}
  </>;
}

interface EvidenceViewerProps {
  readonly language: UiLanguage;
  readonly store: PackageStore;
  readonly storeKey: string;
  readonly evidence: StatementEvidence;
  /** The product source document named by `evidence.documentId` (package validation guarantees it exists). */
  readonly document: SourceDocument | null;
  readonly onClose: () => void;
}

/** N2 "See it on the label": the statement-level English crop and the full page with that region marked. Images come only from
 *  IndexedDB and are re-verified by SHA-256 before display. Without an established box, no crop and no highlight are shown. */
function EvidenceViewer({ language, store, storeKey, evidence, document, onClose }: EvidenceViewerProps) {
  const t = (key: MessageKey): string => message(language, key);
  const [urls, setUrls] = useState<{ readonly crop: string | null; readonly page: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true; const created: string[] = [];
    void (async () => {
      // A full-page image exists only for documents without pending Spanish; bilingual pages are reviewer-only (validated in package.ts).
      const page = evidence.pageImagePath !== null && evidence.pageImageSha256 !== null
        ? await store.readEvidence(storeKey, evidence.pageImagePath, evidence.pageImageSha256) : null;
      const crop = evidence.bboxStatus === 'OK' && evidence.cropPath !== null && evidence.cropSha256 !== null
        ? await store.readEvidence(storeKey, evidence.cropPath, evidence.cropSha256) : null;
      if (!live) return;
      if ((evidence.pageImagePath !== null && page === null) || (evidence.bboxStatus === 'OK' && crop === null)) { setFailed(true); return; }
      const pageUrl = page === null ? null : URL.createObjectURL(page); if (pageUrl !== null) created.push(pageUrl);
      const cropUrl = crop === null ? null : URL.createObjectURL(crop); if (cropUrl !== null) created.push(cropUrl);
      setUrls({ crop: cropUrl, page: pageUrl });
    })();
    return () => { live = false; created.forEach((url) => URL.revokeObjectURL(url)); };
  }, [store, storeKey, evidence]);
  const [width, height] = evidence.pageSize;
  const box = evidence.bboxStatus === 'OK' ? evidence.bbox : null;
  return <section class="evidence card" aria-label={t('evidence.open')} data-evidence-status={evidence.bboxStatus}>
    <p class="evidence-source" data-source-document={evidence.documentId} data-source-date={document?.documentDate}>
      {t('evidence.document')}: {document !== null && <><strong>{documentKind(document)} · {document.documentDate}</strong> · </>}
      <span class="source-id">{evidence.documentId}</span> · {t('reader.page')} {evidence.pageNumber}{evidence.printedPage !== null ? ` (${evidence.printedPage})` : ''}</p>
    <p class="muted">{t('evidence.container')} SHA-256 <Hash value={evidence.containerSha256} /></p>
    {failed && <p class="err" role="alert">{t('evidence.integrity')}</p>}
    {!failed && box === null && <p class="banner warn" role="status" data-evidence="UNAVAILABLE">{t('evidence.unavailable')}</p>}
    {urls?.crop != null && box !== null && <figure class="evidence-crop"><img src={urls.crop} alt={t('evidence.crop')} lang="en" /><figcaption>{t('evidence.crop')}</figcaption>
      {evidence.cropSha256 !== null && <p class="muted" data-crop-sha256={evidence.cropSha256}>{t('evidence.cropFile')} SHA-256 <Hash value={evidence.cropSha256} /></p>}</figure>}
    {urls !== null && urls.page === null && <p class="banner info" data-page-image="REVIEWER_ONLY">{t('evidence.pageReviewerOnly')}</p>}
    {urls !== null && urls.page !== null && <figure class="evidence-page"><div class="page-frame">
      <img src={urls.page} alt={t(box === null ? 'evidence.fullOnly' : 'evidence.page')} />
      {box !== null && <svg class="page-overlay" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <rect class="highlight" data-bbox={box.join(',')} x={box[0]} y={box[1]} width={box[2] - box[0]} height={box[3] - box[1]} /></svg>}
    </div><figcaption>{t(box === null ? 'evidence.fullOnly' : 'evidence.page')}. {t('evidence.original')}</figcaption></figure>}
    <button type="button" onClick={onClose}>{t('evidence.close')}</button>
  </section>;
}

/** The source of a Spanish statement, as named fields (DEC-036). The worker package carries only the document, version, page and hash a reader can check;
 *  this component renders exactly those and never prints the source object, so a field added to a package later cannot reach the screen by itself. */
export function SourceDetails({ language, source }: { readonly language: UiLanguage; readonly source: PackageSource }) {
  const t = (key: MessageKey): string => message(language, key);
  const kindKey: MessageKey = source.kind === 'OFFICIAL_LABEL' ? 'source.official' : source.kind === 'HUMAN' ? 'source.human' : 'source.guide';
  return <div class="source-facts" data-source-kind={source.kind}>
    <p>{t(kindKey)}</p>
    {source.kind === 'OFFICIAL_LABEL' && <>
      <p class="muted" data-source-document={source.documentId}>{t('evidence.document')}: <strong>{source.documentId} · {source.documentVersionDate}</strong> · {t('reader.page')} {source.esPage}</p>
      <p class="muted">SHA-256 <Hash value={source.documentSha256} /></p></>}
    {(source.kind === 'GUIDE_EXACT' || source.kind === 'GUIDE_TEMPLATE') && source.entryRefs !== undefined && source.entryRefs.length > 0 &&
      <p class="muted" data-source-entries>{source.entryRefs.join(', ')}</p>}
  </div>;
}

/** The English statement. The one verified PDF bullet glyph is shown as "•" (display only, D-01); any other unverified glyph id stays exactly as
 *  extracted and is flagged; and whenever the view differs from the stored text the unmodified extracted text stays one tap away. */
export function EnglishStatement({ language, text }: { readonly language: UiLanguage; readonly text: string }) {
  const t = (key: MessageKey): string => message(language, key);
  const unverified = unverifiedGlyphs(text);
  return <>
    <p class="en" lang="en"><strong>{t('reader.en')}:</strong> {displayText(text)}</p>
    {unverified.length > 0 && <p class="banner warn" role="note" data-unmapped-glyph={unverified.join(' ')}>{t('reader.glyphUnknown')}</p>}
    {(displayText(text) !== text || unverified.length > 0) && <details class="raw-extract"><summary>{t('reader.rawText')}</summary><pre class="source-json" lang="en" data-raw-text>{text}</pre></details>}
  </>;
}

/** I8: the exact notice, in Spanish in every UI language, with the reason as a separate chip (never merged into the notice). */
function NoSpanish({ language, reason }: { readonly language: UiLanguage; readonly reason: MissingReason | null }) {
  return <><p class="none" lang="es">{I8_NOTICE}</p>{reason !== null && <ReasonChip language={language} reason={reason} />}</>;
}

interface ReaderProps {
  readonly language: UiLanguage;
  readonly productId: string;
  readonly labelFileId: string;
  readonly store: PackageStore;
  readonly catalog: CatalogIndex | null;
  readonly identity: IdentitySession;
}

function Reader({ language, productId, labelFileId, store, catalog, identity }: ReaderProps) {
  const t = (key: MessageKey): string => message(language, key);
  const [saved, setSaved] = useState<SavedPackage | null>(null); const [document, setDocument] = useState<SavedDocument | null>(null);
  const [rows, setRows] = useState<readonly RenderedStatement[]>([]); const [error, setError] = useState('');
  const [openEvidence, setOpenEvidence] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void (async () => {
      if (identity.state !== 'CONFIRMED' || identity.product.productId !== productId || identity.label.labelFileId !== labelFileId) {
        window.location.hash = productUrl(productId); return;
      }
      const read = await store.readVerified(packageKey(productId, labelFileId));
      if (!current) return;
      if (!read.ok) { setError(t(read.reason === 'NOT_SAVED' ? 'save.network' : 'saved.corrupt')); return; }
      const rendered = await Promise.all(read.saved.body.statements.map((statement) => renderGuard(statement, read.saved.body.capabilityGates.guideMatching)));
      if (!current) return;
      setSaved(read.saved); setDocument(read.document); setRows(rendered);
      await store.putMeta('recent', [{ key: read.saved.key, at: new Date().toISOString() }]);
    })();
    return () => { current = false; };
  }, [identity, labelFileId, productId, store]);
  if (error) return <><a class="back" href={productUrl(productId)}>{t('reader.back')}</a><p class="err" role="alert">{error}</p></>;
  // Reading and re-verifying the saved package from IndexedDB; nothing is downloaded here.
  if (saved === null || document === null) return <p role="status" data-loading="reader">{t('app.loading')}</p>;
  const pkg: ProductPackage = saved.body;
  const stale = labelStaleness(saved, catalog);
  const sections = [...new Set(rows.map((row) => row.section))];
  const openDocument = (): void => { const url = URL.createObjectURL(document.blob); window.open(url, '_blank', 'noopener,noreferrer'); window.setTimeout(() => URL.revokeObjectURL(url), 60_000); };
  const derivedRange = pkg.label.documentKind === 'DERIVED_PAGE_EXTRACT' && pkg.label.documentPageRange !== undefined ? pkg.label.documentPageRange : null;
  const derivedSha = pkg.label.documentSha256; const parentSha = pkg.label.documentParentSha256;
  const sourceDocuments = pkg.product.sourceDocuments ?? [];
  const byId = new Map(sourceDocuments.map((item) => [item.documentId, item] as const));
  // The source document the derived extract was cut from (the main label), kept separate from the statements' own sources.
  const extractSource = derivedRange === null ? null : sourceDocuments.find((item) => item.derivedExtract?.sha256 === derivedSha) ?? null;
  return <>
    <a class="back" href="#/">{t('reader.back')}</a>
    {pkg.synthetic && <p class="banner danger" role="alert">{t('banner.synthetic')}</p>}
    {!pkg.label.complete && <p class="banner warn" role="alert">{t('banner.incomplete')} {pkg.label.unreadablePages.join(', ')} <ReasonChip language={language} reason="OCR_REQUIRED" /></p>}
    {stale.state === 'STALE' && <p class="banner warn" role="alert">{t('banner.stale')}</p>}
    {stale.state === 'UNKNOWN' && <p class="banner info">{t('banner.stale.unknown')}</p>}
    <h1>{pkg.product.name}</h1>
    <p class="muted" data-label-file={pkg.label.labelFileId}>EPA {pkg.product.productId} · {t('identity.version')}: {pkg.label.labelFileId}{pkg.label.acceptedDate !== null ? ` (${pkg.label.acceptedDate})` : ''}</p>
    {derivedRange !== null && derivedSha !== undefined && parentSha !== undefined && <div class="card" data-derived-extract="label-file">
      <p>{withRange(t('source.derived'), derivedRange)}</p>
      {extractSource !== null && <p class="row-source" data-derived-source={extractSource.documentId} data-source-date={extractSource.documentDate}>
        {t('evidence.document')}: <strong>{documentKind(extractSource)} · {extractSource.documentDate}</strong> · <span class="source-id">{extractSource.documentId}</span></p>}
      <p class="muted">{t('source.derivedFile')} SHA-256 <Hash value={derivedSha} /></p>
      <p class="muted">{t('source.parentFile')} SHA-256 <Hash value={parentSha} /></p></div>}
    {workerMayOpenContainer(pkg.label.documentSha256 ?? pkg.label.sha256, pkg.product.sourceDocuments)
      ? <button type="button" data-action="open-original" onClick={openDocument}>{derivedRange !== null ? withRange(t('reader.derived'), derivedRange) : t('reader.original')}</button>
      : <p class="banner info" data-source-restricted="label-file">{t('source.sharedContainer')}</p>}
    <p class="banner info">{t('reader.read')}</p>
    {sections.map((section) => <section class="sec" key={section}><h2>{section.replaceAll('_', ' ')}</h2>{rows.filter((row) => row.section === section).map((row) =>
      <article class={`row s-${row.status}`} key={row.id} data-status={row.status}>
        <EnglishStatement language={language} text={row.en} />
        {row.es === null ? <NoSpanish language={language} reason={missingReason(row.status, row.page, pkg.label.unreadablePages)} />
          : <p class="es" lang="es"><strong>{t('reader.es')}:</strong> {row.es}</p>}
        <StatementSource language={language} document={row.evidence === null ? null : byId.get(row.evidence.documentId) ?? null} label={pkg.label} page={row.page} />
        <details><summary>{t('reader.source')}</summary><p class="muted">{t('reader.page')} {row.page} · {t(STATUS_KEY[row.status])}</p>{row.source !== null && <SourceDetails language={language} source={row.source} />}</details>
        {row.evidence !== null && <button type="button" class="evidence-open" data-statement={row.id} aria-expanded={openEvidence === row.id}
          onClick={() => setOpenEvidence(openEvidence === row.id ? null : row.id)}>{t('evidence.open')}</button>}
        {row.evidence !== null && openEvidence === row.id && <EvidenceViewer language={language} store={store} storeKey={packageKey(productId, labelFileId)}
          evidence={row.evidence} document={byId.get(row.evidence.documentId) ?? null} onClose={() => setOpenEvidence(null)} />}
      </article>)}</section>)}
  </>;
}

export function App() {
  const route = useHashRoute(); const online = useOnline();
  const [language, setLanguageState] = useState<UiLanguage>(readLanguage);
  const setLanguage = (next: UiLanguage): void => { setLanguageState(next); writeLanguage(next); };
  useEffect(() => { document.documentElement.lang = language; }, [language]);  // WCAG 3.1.1: the page language follows the UI language (D-02)
  const [accepted, setAccepted] = useState(() => localStorage.getItem(LIMITATIONS_KEY) === 'yes');
  const [store, setStore] = useState<PackageStore | null>(null); const [catalog, setCatalog] = useState<CatalogIndex | null>(null);
  const [catalogState, setCatalogState] = useState<CatalogState>('LOADING');
  const [saved, setSaved] = useState<readonly SavedPackage[]>([]); const [identity, setIdentity] = useState<IdentitySession>(idleSession());
  const [pending, setPending] = useState<readonly QueueItem[]>([]);
  const [retry, setRetry] = useState<RetryState>(NO_RETRY);
  const reloadSaved = async (target = store): Promise<void> => { if (target !== null) { setSaved(await target.list()); setPending(await target.queued()); } };
  useEffect(() => {
    let current = true;
    void (async () => {
      const opened = await PackageStore.open();
      if (!current) { await opened.close(); return; }
      const stored = (await opened.getCatalog())?.index ?? null;  // last hash-verified catalog persisted in IndexedDB
      setStore(opened); setCatalog(stored); if (stored !== null) setCatalogState('READY'); await reloadSaved(opened);
      const refreshed = await refreshCatalog(opened, DATA_URL);  // on success the verified index is written to IndexedDB
      if (!current) return;
      const next = refreshed.ok ? refreshed.index : refreshed.cached;
      setCatalog(next); setCatalogState(next === null ? 'UNAVAILABLE' : 'READY');
    })();
    return () => { current = false; };
  }, []);
  // A failed download is queued and shown on the home screen. It is retried only when the user presses Retry, never when the network returns (D-09).
  const retryPending = async (key: string): Promise<void> => {
    if (store === null || catalog === null) return;
    setRetry({ key, busy: true, progress: null, error: null });
    const result = await retryQueued(store, catalog, DATA_BASE, key, (progress) => setRetry({ key, busy: true, progress, error: null }));
    await reloadSaved(store);
    setRetry({ key, busy: false, progress: null, error: result.ok ? null : result.reason === 'NETWORK' ? networkFailureKey() : result.reason === 'QUOTA' ? 'save.quota' : 'save.integrity' });
  };
  const cancelPending = async (key: string): Promise<void> => { if (store !== null) { await store.dequeue(key); await reloadSaved(store); } };
  const t = (key: MessageKey): string => message(language, key);
  if (!accepted) return <Frame language={language} setLanguage={setLanguage} online={online}><section class="card"><h1>{t('limitations.title')}</h1><p>{t('limitations.body')}</p><button class="primary" type="button" onClick={() => { localStorage.setItem(LIMITATIONS_KEY, 'yes'); setAccepted(true); }}>{t('limitations.accept')}</button></section></Frame>;
  // Opening IndexedDB; "Downloading" (saved.progress) is reserved for an actual package download.
  let content: ComponentChildren = <p role="status" data-loading="store">{t('app.loading')}</p>;
  if (store !== null) {
    if (route.name === 'home') content = <Home language={language} catalog={catalog} catalogState={catalogState} saved={saved} onRemove={async (key) => { await store.remove(key); await reloadSaved(store); }}
      pending={pending} retry={retry} onRetry={retryPending} onCancel={cancelPending} />;
    else if (route.name === 'product') {
      const product = catalog?.products.find((candidate) => candidate.productId === route.productId);
      // Never say "not in the available catalog" when no catalog is available or it is still loading.
      content = catalogState === 'UNAVAILABLE' ? <p class="banner warn" role="status" data-catalog="UNAVAILABLE">{t('catalog.unavailable')}</p>
        : catalogState === 'LOADING' ? <p role="status" data-loading="catalog">{t('app.loading')}</p>
        : product === undefined ? <p class="err">{t('search.none')}</p> : <ProductConfirmation language={language} product={product} source={route.source} via={route.via} store={store} onSaved={() => reloadSaved(store)} setIdentity={setIdentity} />;
    } else content = <Reader language={language} productId={route.productId} labelFileId={route.labelFileId} store={store} catalog={catalog} identity={identity} />;
  }
  return <Frame language={language} setLanguage={setLanguage} online={online}>{content}</Frame>;
}
