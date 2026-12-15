-- Quote register schema for Azure SQL Database.
-- Safe to run more than once: it only creates what is missing.
-- Run it in Azure portal > your database > Query editor, or with `npm run db:init`.

IF OBJECT_ID('dbo.QuoteCounter', 'U') IS NULL
CREATE TABLE dbo.QuoteCounter (
  Prefix    varchar(8) NOT NULL,   -- BCT, 3SD
  FinYear   char(5)    NOT NULL,   -- 26-27
  LastValue int        NOT NULL,
  CONSTRAINT PK_QuoteCounter PRIMARY KEY (Prefix, FinYear)
);

IF OBJECT_ID('dbo.Quote', 'U') IS NULL
CREATE TABLE dbo.Quote (
  QuoteKey    varchar(32)    NOT NULL,   -- BCT-2627-0001
  Rev         int            NOT NULL,   -- 0 = original, 1 = R1 ...
  Number      varchar(40)    NOT NULL,   -- BCT/Q/26-27/0001
  Status      varchar(12)    NOT NULL,
  Entity      varchar(8)     NOT NULL,   -- BCT, SDC
  Customer    nvarchar(200)  NOT NULL CONSTRAINT DF_Quote_Customer DEFAULT N'',
  Value       decimal(18, 2) NOT NULL CONSTRAINT DF_Quote_Value DEFAULT 0,
  OwnerEmail  nvarchar(320)  NOT NULL,
  OwnerName   nvarchar(200)  NOT NULL,
  CreatedAt   datetime2(3)   NOT NULL,
  UpdatedAt   datetime2(3)   NOT NULL,
  SubmittedAt datetime2(3)   NULL,
  DecidedBy   nvarchar(200)  NULL,
  DecidedAt   datetime2(3)   NULL,
  Note        nvarchar(1000) NOT NULL CONSTRAINT DF_Quote_Note DEFAULT N'',
  Issues      nvarchar(max)  NOT NULL CONSTRAINT DF_Quote_Issues DEFAULT N'[]',  -- JSON array of strings
  Doc         nvarchar(max)  NOT NULL,                                           -- JSON { state, summary }
  CONSTRAINT PK_Quote PRIMARY KEY (QuoteKey, Rev),
  CONSTRAINT UQ_Quote_Number_Rev UNIQUE (Number, Rev),
  CONSTRAINT CK_Quote_Status CHECK (Status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED')),
  CONSTRAINT CK_Quote_Doc_Json CHECK (ISJSON(Doc) = 1)
);

-- Approvers added from within the app. Everyone in the APPROVER_EMAILS setting is also an
-- approver (the fallback); those are not stored here. The API also creates this table on
-- first use if it is missing (same statement as in src/core.js).
IF OBJECT_ID('dbo.Approver', 'U') IS NULL
CREATE TABLE dbo.Approver (
  Email   nvarchar(320) NOT NULL CONSTRAINT PK_Approver PRIMARY KEY,  -- lowercase
  AddedBy nvarchar(320) NOT NULL,
  AddedAt datetime2(3)  NOT NULL CONSTRAINT DF_Approver_AddedAt DEFAULT SYSUTCDATETIME()
);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Quote_OwnerEmail' AND object_id = OBJECT_ID('dbo.Quote'))
CREATE INDEX IX_Quote_OwnerEmail ON dbo.Quote (OwnerEmail);
