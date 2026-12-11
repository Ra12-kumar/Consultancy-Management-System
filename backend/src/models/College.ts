// Colleges ("colleges" table) and their images ("college_images").
export const COLLEGE_TYPES = ['government', 'private', 'deemed', 'autonomous', 'other'] as const;
export const COLLEGE_STATUSES = ['draft', 'published', 'needs_review', 'archived'] as const;
export const OWNERSHIP = ['government', 'government_aided', 'private', 'other'] as const;
export const CATEGORIES = ['university', 'college', 'standalone'] as const;
export const MAX_COLLEGE_IMAGES = 12;
// Fields a directory import may fill or update (unless an admin has locked them).
export const IMPORTABLE_FIELDS = ['name', 'type', 'ownership', 'category', 'subtype', 'state', 'district', 'areaType', 'yearEstablished', 'affiliatedUniversity'] as const;

// Name used for search and duplicate checks: lower case, accents and punctuation removed, "&" as "and".
export const normalizeName = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
