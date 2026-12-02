export type TranslationStatus =
  | 'VERIFIED_OFFICIAL_LABEL'
  | 'VERIFIED_GUIDE_EXACT'
  | 'VERIFIED_GUIDE_TEMPLATE'
  | 'HUMAN_REVIEWED'
  | 'PENDING_REVIEW'
  | 'AMBIGUOUS'
  | 'UNAVAILABLE'
  | 'REJECTED'
  | 'STALE_VERSION';

export type EligibleStatus = Extract<
  TranslationStatus,
  'VERIFIED_OFFICIAL_LABEL' | 'VERIFIED_GUIDE_EXACT' | 'VERIFIED_GUIDE_TEMPLATE' | 'HUMAN_REVIEWED'
>;

export interface CapabilityGate {
  readonly decision: 'PASS' | 'INCOMPLETE' | 'NO_GO';
  readonly resultSha256: string | null;
  readonly runId?: string | null;
  readonly corpusManifestSha256?: string | null;
}

/**
 * The worker-facing source of an eligible statement (DEC-036). CLOSED, one exact shape per kind: it names the document, version, page and hash
 * a worker can check, and nothing about who reviewed or confirmed it. Reviewer and author identities, qualification ids, private notes, the
 * rejected alternative and the adjudication are internal records and never appear here; `parseSource` rejects any other key.
 */
export interface OfficialLabelSource {
  readonly kind: 'OFFICIAL_LABEL';
  readonly productId: string; readonly labelFileId: string; readonly documentId: string; readonly documentVersionDate: string;
  readonly documentSha256: string; readonly documentBytes: number; readonly sourceUrl: string; readonly labelSha256: string;
  readonly extractionState: string; readonly extractionMethod: string;
  readonly enPage: number; readonly enBbox: readonly number[]; readonly esPage: number; readonly esBbox: readonly number[];
  readonly statementIds?: readonly string[]; readonly esStatementIds?: readonly string[]; readonly alignment?: string; readonly esSha256?: string;
}
export interface HumanSource { readonly kind: 'HUMAN'; readonly esSha256?: string }
export interface GuideSource {
  readonly kind: 'GUIDE_EXACT' | 'GUIDE_TEMPLATE';
  readonly entryRefs?: readonly string[]; readonly guide?: unknown; readonly guards?: unknown; readonly esSha256?: string; readonly statementIds?: readonly string[];
}
export type PackageSource = OfficialLabelSource | HumanSource | GuideSource;

export interface PackageStatement {
  readonly id: string;
  readonly section: string;
  readonly route: string | null;
  readonly en: string;
  readonly es: string | null;
  readonly status: TranslationStatus;
  readonly enSha256: string;
  readonly esSha256: string | null;
  readonly page: number;
  readonly bbox: readonly [number, number, number, number];
  readonly source?: PackageSource;
  readonly synthetic: boolean;
  readonly evidence?: StatementEvidence;
}

/** Statement-level source evidence (N2). English only; Spanish crops are restricted reviewer evidence and never ship. */
export interface StatementEvidence {
  readonly lang: 'en';
  readonly bboxStatus: 'OK' | 'UNAVAILABLE';
  readonly method: string;
  readonly reason: string | null;
  readonly documentId: string;
  /** SHA-256 of the container PDF that holds the source document's page range. Not an original-file hash of the document. */
  readonly containerSha256: string;
  readonly pageNumber: number;
  readonly pdfPageIndex: number;
  readonly printedPage: number | null;
  readonly pageSize: readonly [number, number];
  readonly bbox: readonly [number, number, number, number] | null;
  readonly cropPath: string | null;
  readonly cropSha256: string | null;
  /** Full-page context image; always null for reviewer-only (bilingual) source documents. */
  readonly pageImagePath: string | null;
  readonly pageImageSha256: string | null;
}

export interface SavedEvidenceAsset {
  readonly key: string;
  readonly packageKey: string;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly blob: Blob;
}

export interface CoverageCell {
  readonly count: number;
  readonly percentOfStatements: number | null;
}

export interface Coverage {
  readonly statements: number;
  readonly guideExact: CoverageCell;
  readonly template: CoverageCell;
  readonly officialLabelTranslation: CoverageCell;
  readonly humanReviewed: CoverageCell;
  readonly awaitingReview: CoverageCell;
  readonly ambiguous: CoverageCell;
  readonly untranslated: CoverageCell;
  readonly rejected: CoverageCell;
  readonly staleVersion: CoverageCell;
  readonly note: string;
}

export interface PackageLabel {
  readonly labelFileId: string;
  readonly sha256: string;
  readonly url: string;
  readonly acceptedDate: string | null;
  readonly pages: number;
  readonly complete: boolean;
  readonly unreadablePages: readonly number[];
  readonly versions: readonly string[];
  readonly documentPath?: string;
  /** SHA-256 of the offline document file itself (for a derived extract: the extract's own hash, never the container's). */
  readonly documentSha256?: string;
  readonly documentBytes?: number;
  /** Present when the offline document is a derived page-range extract of the label file (N4). */
  readonly documentKind?: 'DERIVED_PAGE_EXTRACT';
  readonly documentParentSha256?: string;
  readonly documentPageRange?: readonly [number, number];
  readonly documentDisclosure?: string;
}

/** Derived secondary identifier over page content streams; never an original-file hash. */
export interface PageContentDigest {
  readonly algorithm: string;
  readonly version: number;
  readonly role: string;
  readonly isOriginalFileHash: false;
  readonly pages: readonly [number, number];
  readonly sha256: string;
}

/** A derived page-range extract of a container PDF: a new file with its own hash, not an EPA-published original. */
export interface DerivedExtract {
  readonly kind: 'DERIVED_PAGE_EXTRACT';
  readonly documentPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly pageRange: readonly [number, number];
  readonly parentContainerSha256: string;
  readonly disclosure: string;
}

export interface SourceDocument {
  readonly schemaVersion: string;
  readonly documentId: string;
  readonly kind: string;
  readonly labelFileId: string;
  readonly productId: string;
  readonly documentDate: string;
  readonly approvalNotationDate?: string;
  readonly containedInDocumentId?: string;
  readonly pageRange: readonly [number, number];
  readonly sourceUrl: string;
  /** SHA-256 and byte size of the container PDF that holds this document's page range; not an original-file hash. */
  readonly containerSha256: string;
  readonly containerBytes: number;
  readonly provenanceNote: string;
  readonly extractionState?: string;
  readonly workerAccess: 'ALLOWED' | 'REVIEWER_ONLY';
  readonly pageContentDigest?: PageContentDigest;
  readonly derivedExtract?: DerivedExtract;
}

export interface PackageProduct {
  readonly productId: string;
  readonly name: string;
  readonly registrant?: string;
  readonly aliases?: readonly string[];
  readonly status?: string;
  readonly restrictedUse?: boolean;
  readonly signalWord?: string;
  readonly decisionNumber?: string;
  readonly dataMode?: 'PREBUILT_STATIC' | 'LIVE_REFRESH';
  readonly lastRefreshedAt?: string;
  readonly extractionStatus?: string;
  readonly sourceDocuments?: readonly SourceDocument[];
  readonly relationships?: readonly RegistrationRelationship[];
}

export interface ProductPackage {
  readonly schemaVersion: '1.0.0';
  readonly synthetic: boolean;
  readonly product: PackageProduct;
  readonly label: PackageLabel;
  readonly guide: Readonly<Record<string, unknown>>;
  readonly capabilityGates: { readonly guideMatching: CapabilityGate };
  readonly builtAt: string;
  readonly statements: readonly PackageStatement[];
  readonly coverage: Coverage;
  readonly contentHash: string;
}

export interface CatalogLabel {
  readonly labelFileId: string;
  readonly acceptedDate: string | null;
  readonly contentHash: string;
  readonly path: string;
  readonly bytes?: number;
  readonly documentPath?: string;
  readonly documentSha256?: string;
  readonly documentBytes?: number;
  readonly synthetic: boolean;
  readonly complete: boolean;
  readonly coverage: Coverage;
  readonly publishedAt: string;
}

export interface RelationshipProvenance {
  readonly source: string;
  readonly recordPath: string;
  readonly recordSha256: string;
  readonly field: string;
}

/** Typed registration relationships from explicit PPLS fields (N3). Never inferred from similar names or shared actives. */
export type RegistrationRelationship =
  | { readonly type: 'TRANSFER'; readonly fromRegNo: string; readonly toRegNo: string; readonly transferDate: string | null;
      readonly transferDateStatus: 'SOURCE_PROVIDED' | 'UNAVAILABLE'; readonly previousCompany: string | null; readonly provenance: RelationshipProvenance }
  | { readonly type: 'OLD_REGISTRATION'; readonly regNo: string; readonly ofRegNo: string; readonly provenance: RelationshipProvenance }
  | { readonly type: 'ALTERNATE_BRAND'; readonly name: string; readonly regNo: string; readonly brandStatus: 'ACTIVE' | 'INACTIVE'; readonly provenance: RelationshipProvenance };

export interface CatalogProduct {
  readonly productId: string;
  readonly name: string;
  readonly registrant: string;
  readonly aliases: readonly string[];
  readonly relationships?: readonly RegistrationRelationship[];
  readonly labels: readonly CatalogLabel[];
  readonly status?: string;
  readonly restrictedUse?: boolean;
  readonly signalWord?: string;
  readonly decisionNumber?: string;
  readonly dataMode?: 'PREBUILT_STATIC' | 'LIVE_REFRESH';
  readonly lastRefreshedAt?: string;
  readonly extractionStatus?: string;
  readonly sourceDocuments?: readonly SourceDocument[];
}

export interface CatalogIndex {
  readonly schemaVersion: '1.0.0';
  readonly generatedAt: string;
  readonly synthetic: boolean;
  readonly products: readonly CatalogProduct[];
  readonly indexHash: string;
  readonly catalogMode?: 'PREBUILT_STATIC';
  readonly lastRefreshedAt?: string;
  readonly livePplsStatus?: string;
}

export interface SavedPackage {
  readonly key: string;
  readonly productId: string;
  readonly labelFileId: string;
  readonly productName: string;
  readonly contentHash: string;
  readonly savedAt: string;
  readonly packageBytes: number;
  readonly documentBytes: number;
  readonly body: ProductPackage;
}

export interface SavedDocument {
  readonly key: string;
  readonly labelFileId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly blob: Blob;
}

export interface QueueItem {
  readonly key: string;
  readonly productId: string;
  readonly labelFileId: string;
  readonly packageUrl: string;
  readonly documentUrl: string;
  readonly attempts: number;
  readonly queuedAt: string;
  readonly lastError: string;
}
