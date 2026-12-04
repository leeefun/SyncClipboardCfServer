CREATE TABLE IF NOT EXISTS HistoryRecords (
  ID INTEGER PRIMARY KEY AUTOINCREMENT,
  UserId TEXT NOT NULL DEFAULT 'default_user',
  Type INTEGER NOT NULL,
  Text TEXT NOT NULL DEFAULT '',
  Size INTEGER NOT NULL DEFAULT 0,
  TransferDataFile TEXT NOT NULL DEFAULT '',
  TransferDataHash TEXT NOT NULL DEFAULT '',
  TransferDataSha256 TEXT NOT NULL DEFAULT '',
  TransferDataMd5 TEXT NOT NULL DEFAULT '',
  FilePaths TEXT NOT NULL DEFAULT '[]',
  Hash TEXT NOT NULL,
  CreateTime INTEGER NOT NULL,
  LastAccessed INTEGER NOT NULL,
  LastModified INTEGER NOT NULL,
  Stared INTEGER NOT NULL DEFAULT 0,
  Pinned INTEGER NOT NULL DEFAULT 0,
  "From" TEXT NOT NULL DEFAULT '',
  Tags TEXT NOT NULL DEFAULT '',
  Title TEXT DEFAULT NULL,
  ExtraData TEXT,
  Version INTEGER NOT NULL DEFAULT 0,
  IsDeleted INTEGER NOT NULL DEFAULT 0,
  FolderId INTEGER NOT NULL DEFAULT 0
);

DELETE FROM HistoryRecords
WHERE ID NOT IN (
  SELECT MIN(ID) FROM HistoryRecords GROUP BY UserId, Type, Hash
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_h_user_type_hash ON HistoryRecords(UserId, Type, Hash);
CREATE INDEX IF NOT EXISTS idx_h_user_type_hash ON HistoryRecords(UserId, Type, Hash);
CREATE INDEX IF NOT EXISTS idx_h_user_create   ON HistoryRecords(UserId, CreateTime);
CREATE INDEX IF NOT EXISTS idx_h_user_access   ON HistoryRecords(UserId, LastAccessed);
CREATE INDEX IF NOT EXISTS idx_h_user_modify   ON HistoryRecords(UserId, LastModified);

CREATE INDEX IF NOT EXISTS idx_h_user_list ON HistoryRecords(UserId, IsDeleted, Pinned, CreateTime);

CREATE INDEX IF NOT EXISTS idx_h_user_type_lhash ON HistoryRecords(UserId, LOWER(Hash), Type);

CREATE INDEX IF NOT EXISTS idx_h_user_stared_create      ON HistoryRecords(UserId, Stared, CreateTime);
CREATE INDEX IF NOT EXISTS idx_h_user_stared_type_create ON HistoryRecords(UserId, Stared, Type, CreateTime);

CREATE TABLE IF NOT EXISTS Meta (
  Key TEXT PRIMARY KEY,
  Value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS Folders (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  UserId TEXT NOT NULL DEFAULT 'default_user',
  Name TEXT NOT NULL,
  SortOrder INTEGER NOT NULL DEFAULT 0,
  CreateTime INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_folders_user_name ON Folders(UserId, Name);
