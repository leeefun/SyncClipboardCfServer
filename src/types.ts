export enum ProfileType {
  Text = 0,
  File = 1,
  Image = 2,
  Group = 3,
  Unknown = 4,
  None = 5,
}

export enum ProfileTypeFilter {
  None = 0,
  Text = 1 << ProfileType.Text,
  File = 1 << ProfileType.File,
  Image = 1 << ProfileType.Image,
  Group = 1 << ProfileType.Group,
  FileAndGroup = File | Group,
  All = Text | File | Image | Group,
}

export interface ProfileDto {
  type: ProfileType;
  hash: string;
  text: string;
  hasData: boolean;
  dataName?: string | null;
  transferDataHash?: string | null;
  size?: number | null;
  syncedAt?: string | null;
}

export interface ServerCapabilitiesDto {
  historySync: boolean;
  historyTags: boolean;
  historyTitle: boolean;
}

export interface HistoryRecordDto {
  tags?: string[] | null;
  title?: string | null;
  hash: string;
  text: string;
  type: ProfileType;
  createTime: string;
  lastModified: string;
  lastAccessed: string;
  starred: boolean;
  pinned: boolean;
  size: number;
  hasData: boolean;
  version: number;
  isDeleted: boolean;
}

export interface HistoryRecordCreateDto {
  tags?: string[] | null;
  title?: string | null;
  text?: string | null;
  stared?: boolean | null;
  pinned?: boolean | null;
  extraData?: string | null;
}

export interface HistoryRecordUpdateDto {
  tags?: string[] | null;
  title?: string | null;
  starred?: boolean | null;
  pinned?: boolean | null;
  isDelete?: boolean | null;
  version?: number | null;
  lastModified?: string | null;
  lastAccessed?: string | null;
}

export interface HistoryQueryDto {
  page: number;
  before?: Date | null;
  after?: Date | null;
  modifiedAfter?: Date | null;
  types: ProfileTypeFilter;
  searchText?: string | null;
  searchTitles?: boolean;
  starred?: boolean | null;
  sortByLastAccessed: boolean;
  tags?: string[] | null;
  onlyUntagged?: boolean;
}

export interface HistoryStatisticsDto {
  totalCount: number;
  starredCount: number;
  deletedCount: number;
  activeCount: number;
  totalFileSizeMB: number;
}

export interface HistoryRecordEntity {
  id?: number;
  userId: string;
  type: ProfileType;
  text: string;
  size: number;
  transferDataFile: string;
  transferDataHash?: string;
  filePaths: string[];
  hash: string;
  createTime: number;
  lastAccessed: number;
  lastModified: number;
  stared: boolean;
  pinned: boolean;
  tags?: string[] | null;
  title?: string | null;
  version: number;
  isDeleted: boolean;
  folderId?: number;
}

export const HARD_CODED_USER_ID = 'default_user';
export const PAGE_SIZE = 50;
export const HISTORY_UPDATE_THRESHOLD_MS = 5 * 60 * 1000;

export const INT32_MIN = -2147483648;
export const INT32_MAX = 2147483647;

export function isValidProfileHash(hash: string): boolean {
  return !hash.includes('/') && !hash.includes('\\');
}
