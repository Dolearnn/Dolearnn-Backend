-- DoLearnn Admissions (admissions.dolearnn.com): institutions, courses,
-- versioned admission requirements, cut-off history, aggregate formulas, the
-- learner's academic profile, eligibility and recommendation reports, the AI
-- analyst, consultations, staff roles and settings. Also adds a "link" column
-- to Notification. Additive only, and safe to run more than once.
-- Run this on the live database before deploying the backend that uses it.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmInstitutionType" AS ENUM ('UNIVERSITY', 'POLYTECHNIC', 'COLLEGE_OF_EDUCATION', 'MONOTECHNIC', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmOwnership" AS ENUM ('FEDERAL', 'STATE', 'PRIVATE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmPublishStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmVerification" AS ENUM ('UNVERIFIED', 'VERIFIED', 'OFFICIAL', 'OUTDATED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmSourceType" AS ENUM ('OFFICIAL_WEBSITE', 'OFFICIAL_BROCHURE', 'JAMB', 'OFFICIAL_ANNOUNCEMENT', 'NEWS', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmCutoffKind" AS ENUM ('NATIONAL_MINIMUM', 'INSTITUTION_MINIMUM', 'DEPARTMENTAL', 'MERIT', 'CATCHMENT', 'ELDS', 'SUPPLEMENTARY', 'ADMITTED_LOWEST');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmScoreType" AS ENUM ('UTME', 'AGGREGATE', 'POST_UTME');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmExamBody" AS ENUM ('WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmResultStatus" AS ENUM ('RELEASED', 'AWAITING', 'WITHHELD');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmEligibilityOutcome" AS ENUM ('ELIGIBLE', 'NOT_ELIGIBLE', 'INCOMPLETE', 'UNABLE_TO_VERIFY');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmStaffRole" AS ENUM ('SUPER_ADMIN', 'DATA_MANAGER', 'SUPPORT_AGENT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmConsultantStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmSlotStatus" AS ENUM ('OPEN', 'HELD', 'BOOKED', 'BLOCKED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmBookingStatus" AS ENUM ('PENDING_PAYMENT', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'NO_SHOW');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmPaymentStatus" AS ENUM ('NOT_REQUIRED', 'UNPAID', 'PAID', 'FAILED', 'REFUND_PENDING', 'REFUNDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmAnnouncementKind" AS ENUM ('APPLICATION_OPEN', 'POST_UTME_REGISTRATION', 'SCREENING_DATE', 'DEADLINE', 'ADMISSION_LIST', 'REQUIREMENT_CHANGE', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmFactKind" AS ENUM ('FEES', 'ACCOMMODATION', 'POST_UTME', 'DIRECT_ENTRY', 'APPLICATION_PROCEDURE', 'CALENDAR', 'CONTACT', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmTicketKind" AS ENUM ('SUPPORT', 'DATA_ISSUE', 'BOOKING_DISPUTE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmTicketStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "AdmChatRole" AS ENUM ('USER', 'ASSISTANT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "link" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmDataSource" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT,
    "sourceType" "AdmSourceType" NOT NULL,
    "publisher" TEXT,
    "accessedAt" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmDataSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmVerificationEvent" (
    "id" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "fromStatus" "AdmVerification",
    "toStatus" "AdmVerification" NOT NULL,
    "note" TEXT,
    "sourceId" TEXT,
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmVerificationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmAcademicSession" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startYear" INTEGER NOT NULL,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmAcademicSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmInstitution" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "shortName" TEXT,
    "type" "AdmInstitutionType" NOT NULL,
    "ownership" "AdmOwnership" NOT NULL,
    "state" TEXT NOT NULL,
    "city" TEXT,
    "description" TEXT,
    "website" TEXT,
    "admissionPortal" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "address" TEXT,
    "logoUrl" TEXT,
    "coverUrl" TEXT,
    "yearFounded" INTEGER,
    "status" "AdmPublishStatus" NOT NULL DEFAULT 'DRAFT',
    "isDemo" BOOLEAN NOT NULL DEFAULT false,
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmInstitution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmFaculty" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmFaculty_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmDepartment" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "facultyId" TEXT,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmDepartment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmCourse" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "description" TEXT,
    "degree" TEXT,
    "durationYears" INTEGER,
    "careers" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmCourse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmOffering" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "facultyId" TEXT,
    "departmentId" TEXT,
    "degree" TEXT,
    "durationYears" INTEGER,
    "description" TEXT,
    "status" "AdmPublishStatus" NOT NULL DEFAULT 'PUBLISHED',
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmOffering_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmSubject" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isUtme" BOOLEAN NOT NULL DEFAULT true,
    "isOlevel" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AdmSubject_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmRequirement" (
    "id" TEXT NOT NULL,
    "offeringId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "minUtmeScore" INTEGER,
    "utmeRules" JSONB NOT NULL DEFAULT '[]',
    "olevelRules" JSONB NOT NULL DEFAULT '[]',
    "olevelMinCredits" INTEGER NOT NULL DEFAULT 5,
    "olevelMaxSittings" INTEGER NOT NULL DEFAULT 2,
    "acceptedBodies" "AdmExamBody"[] DEFAULT ARRAY['WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE']::"AdmExamBody"[],
    "postUtmeRequired" BOOLEAN NOT NULL DEFAULT false,
    "postUtmeMinScore" DECIMAL(7,2),
    "postUtmeMaxScore" INTEGER,
    "directEntry" TEXT,
    "otherConditions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "notes" TEXT,
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmRequirement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmCutoff" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT,
    "institutionType" "AdmInstitutionType",
    "offeringId" TEXT,
    "sessionId" TEXT NOT NULL,
    "kind" "AdmCutoffKind" NOT NULL,
    "scoreType" "AdmScoreType" NOT NULL,
    "value" DECIMAL(7,2) NOT NULL,
    "maxScore" INTEGER,
    "label" TEXT,
    "notes" TEXT,
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmCutoff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmFormula" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "offeringIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "components" JSONB NOT NULL,
    "rounding" JSONB NOT NULL DEFAULT '{"mode":"NONE","decimals":2}',
    "maxScore" DECIMAL(7,2) NOT NULL,
    "explanation" TEXT,
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmFormula_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmFact" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "sessionId" TEXT,
    "kind" "AdmFactKind" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "amountMin" INTEGER,
    "amountMax" INTEGER,
    "eventDate" TIMESTAMP(3),
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmFact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmAnnouncement" (
    "id" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "sessionId" TEXT,
    "kind" "AdmAnnouncementKind" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "eventDate" TIMESTAMP(3),
    "deadline" TIMESTAMP(3),
    "status" "AdmPublishStatus" NOT NULL DEFAULT 'DRAFT',
    "publishedAt" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "verification" "AdmVerification" NOT NULL DEFAULT 'UNVERIFIED',
    "sourceId" TEXT,
    "collectedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verificationNote" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmAnnouncement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "stateOfOrigin" TEXT,
    "preferredStates" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "preferredTypes" "AdmInstitutionType"[] DEFAULT ARRAY[]::"AdmInstitutionType"[],
    "preferredOwnership" "AdmOwnership"[] DEFAULT ARRAY[]::"AdmOwnership"[],
    "preferredCourseIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "consentAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmUtmeResult" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "examYear" INTEGER NOT NULL,
    "regNumber" TEXT,
    "total" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmUtmeResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmUtmeScore" (
    "id" TEXT NOT NULL,
    "resultId" TEXT NOT NULL,
    "subjectCode" TEXT NOT NULL,
    "score" INTEGER NOT NULL,

    CONSTRAINT "AdmUtmeScore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmOlevelSitting" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "body" "AdmExamBody" NOT NULL,
    "examYear" INTEGER NOT NULL,
    "examSeries" TEXT,
    "status" "AdmResultStatus" NOT NULL DEFAULT 'RELEASED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmOlevelSitting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmOlevelGrade" (
    "id" TEXT NOT NULL,
    "sittingId" TEXT NOT NULL,
    "subjectCode" TEXT NOT NULL,
    "grade" TEXT NOT NULL,

    CONSTRAINT "AdmOlevelGrade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmPostUtmeResult" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "sessionId" TEXT,
    "score" DECIMAL(7,2) NOT NULL,
    "maxScore" INTEGER NOT NULL,
    "screeningType" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmPostUtmeResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmSavedInstitution" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "notify" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmSavedInstitution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmShortlist" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "offeringId" TEXT NOT NULL,
    "rank" INTEGER,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmShortlist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmSavedCourse" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmSavedCourse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmEligibilityReport" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "offeringId" TEXT NOT NULL,
    "sessionId" TEXT,
    "outcome" "AdmEligibilityOutcome" NOT NULL,
    "provisionalOutcome" "AdmEligibilityOutcome",
    "checks" JSONB NOT NULL,
    "aggregate" JSONB,
    "inputs" JSONB NOT NULL,
    "requirementVerification" "AdmVerification",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmEligibilityReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmRecommendationReport" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "summary" JSONB NOT NULL,
    "items" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmRecommendationReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmConversation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" "AdmChatRole" NOT NULL,
    "content" TEXT NOT NULL,
    "sources" JSONB,
    "toolCalls" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmConsultCategory" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmConsultCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmConsultant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "photoUrl" TEXT,
    "bio" TEXT NOT NULL,
    "qualifications" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "yearsExperience" INTEGER,
    "experienceVerified" BOOLEAN NOT NULL DEFAULT false,
    "price" INTEGER NOT NULL,
    "sessionMinutes" INTEGER NOT NULL DEFAULT 45,
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Lagos',
    "meetingUrl" TEXT,
    "status" "AdmConsultantStatus" NOT NULL DEFAULT 'PENDING',
    "statusNote" TEXT,
    "approvedAt" TIMESTAMP(3),
    "ratingAvg" DECIMAL(3,2) NOT NULL DEFAULT 0,
    "ratingCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmConsultant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmConsultantCategory" (
    "consultantId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,

    CONSTRAINT "AdmConsultantCategory_pkey" PRIMARY KEY ("consultantId","categoryId")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmSlot" (
    "id" TEXT NOT NULL,
    "consultantId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" "AdmSlotStatus" NOT NULL DEFAULT 'OPEN',
    "bookingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmSlot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmBooking" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "consultantId" TEXT NOT NULL,
    "slotId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "concern" TEXT NOT NULL,
    "status" "AdmBookingStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "paymentStatus" "AdmPaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "price" INTEGER NOT NULL,
    "platformFee" INTEGER NOT NULL,
    "consultantEarning" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "holdExpiresAt" TIMESTAMP(3),
    "meetingUrl" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" TEXT,
    "cancelReason" TEXT,
    "rescheduleCount" INTEGER NOT NULL DEFAULT 0,
    "followUp" TEXT,
    "followUpAt" TIMESTAMP(3),
    "reminder24SentAt" TIMESTAMP(3),
    "reminder1SentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmBooking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmPayment" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" "AdmPaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "gateway" "PaymentGateway" NOT NULL,
    "channel" TEXT,
    "paidAt" TIMESTAMP(3),
    "refundAmount" INTEGER,
    "refundedAt" TIMESTAMP(3),
    "refundNote" TEXT,
    "recordedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmReview" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "consultantId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmStaff" (
    "userId" TEXT NOT NULL,
    "role" "AdmStaffRole" NOT NULL,
    "grantedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmStaff_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmSetting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmEvent" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "entityId" TEXT,
    "query" TEXT,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AdmTicket" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "AdmTicketKind" NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "AdmTicketStatus" NOT NULL DEFAULT 'OPEN',
    "entityType" TEXT,
    "entityId" TEXT,
    "assignedToId" TEXT,
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmTicket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmDataSource_sourceType_accessedAt_idx" ON "AdmDataSource"("sourceType", "accessedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmVerificationEvent_entityType_entityId_createdAt_idx" ON "AdmVerificationEvent"("entityType", "entityId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmAcademicSession_name_key" ON "AdmAcademicSession"("name");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmAcademicSession_startYear_key" ON "AdmAcademicSession"("startYear");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmInstitution_slug_key" ON "AdmInstitution"("slug");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmInstitution_status_type_ownership_state_idx" ON "AdmInstitution"("status", "type", "ownership", "state");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmInstitution_name_idx" ON "AdmInstitution"("name");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmFaculty_institutionId_slug_key" ON "AdmFaculty"("institutionId", "slug");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmDepartment_facultyId_idx" ON "AdmDepartment"("facultyId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmDepartment_institutionId_slug_key" ON "AdmDepartment"("institutionId", "slug");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmCourse_slug_key" ON "AdmCourse"("slug");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmCourse_field_idx" ON "AdmCourse"("field");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmCourse_name_idx" ON "AdmCourse"("name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmOffering_courseId_idx" ON "AdmOffering"("courseId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmOffering_institutionId_courseId_key" ON "AdmOffering"("institutionId", "courseId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmRequirement_sessionId_idx" ON "AdmRequirement"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmRequirement_offeringId_sessionId_key" ON "AdmRequirement"("offeringId", "sessionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmCutoff_institutionId_sessionId_idx" ON "AdmCutoff"("institutionId", "sessionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmCutoff_offeringId_sessionId_idx" ON "AdmCutoff"("offeringId", "sessionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmCutoff_institutionType_kind_sessionId_idx" ON "AdmCutoff"("institutionType", "kind", "sessionId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmFormula_institutionId_sessionId_name_key" ON "AdmFormula"("institutionId", "sessionId", "name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmFact_institutionId_kind_idx" ON "AdmFact"("institutionId", "kind");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmAnnouncement_institutionId_publishedAt_idx" ON "AdmAnnouncement"("institutionId", "publishedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmAnnouncement_status_publishedAt_idx" ON "AdmAnnouncement"("status", "publishedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmAnnouncement_deadline_idx" ON "AdmAnnouncement"("deadline");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmProfile_userId_key" ON "AdmProfile"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmUtmeResult_profileId_examYear_key" ON "AdmUtmeResult"("profileId", "examYear");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmUtmeScore_resultId_subjectCode_key" ON "AdmUtmeScore"("resultId", "subjectCode");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmOlevelSitting_profileId_idx" ON "AdmOlevelSitting"("profileId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmOlevelGrade_sittingId_subjectCode_key" ON "AdmOlevelGrade"("sittingId", "subjectCode");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmPostUtmeResult_profileId_idx" ON "AdmPostUtmeResult"("profileId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmSavedInstitution_institutionId_notify_idx" ON "AdmSavedInstitution"("institutionId", "notify");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmSavedInstitution_userId_institutionId_key" ON "AdmSavedInstitution"("userId", "institutionId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmShortlist_userId_offeringId_key" ON "AdmShortlist"("userId", "offeringId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmSavedCourse_userId_courseId_key" ON "AdmSavedCourse"("userId", "courseId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmEligibilityReport_userId_createdAt_idx" ON "AdmEligibilityReport"("userId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmEligibilityReport_createdAt_idx" ON "AdmEligibilityReport"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmRecommendationReport_userId_createdAt_idx" ON "AdmRecommendationReport"("userId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmRecommendationReport_createdAt_idx" ON "AdmRecommendationReport"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmConversation_userId_updatedAt_idx" ON "AdmConversation"("userId", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmConversation_createdAt_idx" ON "AdmConversation"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmMessage_conversationId_createdAt_idx" ON "AdmMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmMessage_role_createdAt_idx" ON "AdmMessage"("role", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmConsultCategory_slug_key" ON "AdmConsultCategory"("slug");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmConsultant_userId_key" ON "AdmConsultant"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmConsultant_status_idx" ON "AdmConsultant"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmConsultantCategory_categoryId_idx" ON "AdmConsultantCategory"("categoryId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmSlot_bookingId_key" ON "AdmSlot"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmSlot_status_startsAt_idx" ON "AdmSlot"("status", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmSlot_consultantId_startsAt_key" ON "AdmSlot"("consultantId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmBooking_reference_key" ON "AdmBooking"("reference");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmBooking_userId_startsAt_idx" ON "AdmBooking"("userId", "startsAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmBooking_consultantId_startsAt_idx" ON "AdmBooking"("consultantId", "startsAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmBooking_status_holdExpiresAt_idx" ON "AdmBooking"("status", "holdExpiresAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmBooking_status_startsAt_idx" ON "AdmBooking"("status", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmPayment_reference_key" ON "AdmPayment"("reference");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmPayment_bookingId_idx" ON "AdmPayment"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmPayment_status_paidAt_idx" ON "AdmPayment"("status", "paidAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AdmReview_bookingId_key" ON "AdmReview"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmReview_consultantId_createdAt_idx" ON "AdmReview"("consultantId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmEvent_kind_createdAt_idx" ON "AdmEvent"("kind", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmEvent_kind_entityId_idx" ON "AdmEvent"("kind", "entityId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmTicket_status_createdAt_idx" ON "AdmTicket"("status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdmTicket_userId_createdAt_idx" ON "AdmTicket"("userId", "createdAt");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmInstitution" ADD CONSTRAINT "AdmInstitution_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFaculty" ADD CONSTRAINT "AdmFaculty_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmDepartment" ADD CONSTRAINT "AdmDepartment_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmDepartment" ADD CONSTRAINT "AdmDepartment_facultyId_fkey" FOREIGN KEY ("facultyId") REFERENCES "AdmFaculty"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOffering" ADD CONSTRAINT "AdmOffering_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOffering" ADD CONSTRAINT "AdmOffering_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "AdmCourse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOffering" ADD CONSTRAINT "AdmOffering_facultyId_fkey" FOREIGN KEY ("facultyId") REFERENCES "AdmFaculty"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOffering" ADD CONSTRAINT "AdmOffering_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "AdmDepartment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOffering" ADD CONSTRAINT "AdmOffering_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmRequirement" ADD CONSTRAINT "AdmRequirement_offeringId_fkey" FOREIGN KEY ("offeringId") REFERENCES "AdmOffering"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmRequirement" ADD CONSTRAINT "AdmRequirement_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmRequirement" ADD CONSTRAINT "AdmRequirement_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmCutoff" ADD CONSTRAINT "AdmCutoff_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmCutoff" ADD CONSTRAINT "AdmCutoff_offeringId_fkey" FOREIGN KEY ("offeringId") REFERENCES "AdmOffering"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmCutoff" ADD CONSTRAINT "AdmCutoff_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmCutoff" ADD CONSTRAINT "AdmCutoff_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFormula" ADD CONSTRAINT "AdmFormula_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFormula" ADD CONSTRAINT "AdmFormula_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFormula" ADD CONSTRAINT "AdmFormula_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFact" ADD CONSTRAINT "AdmFact_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFact" ADD CONSTRAINT "AdmFact_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmFact" ADD CONSTRAINT "AdmFact_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmAnnouncement" ADD CONSTRAINT "AdmAnnouncement_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmAnnouncement" ADD CONSTRAINT "AdmAnnouncement_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmAnnouncement" ADD CONSTRAINT "AdmAnnouncement_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "AdmDataSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmProfile" ADD CONSTRAINT "AdmProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmUtmeResult" ADD CONSTRAINT "AdmUtmeResult_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AdmProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmUtmeScore" ADD CONSTRAINT "AdmUtmeScore_resultId_fkey" FOREIGN KEY ("resultId") REFERENCES "AdmUtmeResult"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOlevelSitting" ADD CONSTRAINT "AdmOlevelSitting_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AdmProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmOlevelGrade" ADD CONSTRAINT "AdmOlevelGrade_sittingId_fkey" FOREIGN KEY ("sittingId") REFERENCES "AdmOlevelSitting"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmPostUtmeResult" ADD CONSTRAINT "AdmPostUtmeResult_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AdmProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmPostUtmeResult" ADD CONSTRAINT "AdmPostUtmeResult_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmPostUtmeResult" ADD CONSTRAINT "AdmPostUtmeResult_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmSavedInstitution" ADD CONSTRAINT "AdmSavedInstitution_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmSavedInstitution" ADD CONSTRAINT "AdmSavedInstitution_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "AdmInstitution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmShortlist" ADD CONSTRAINT "AdmShortlist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmShortlist" ADD CONSTRAINT "AdmShortlist_offeringId_fkey" FOREIGN KEY ("offeringId") REFERENCES "AdmOffering"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmSavedCourse" ADD CONSTRAINT "AdmSavedCourse_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmSavedCourse" ADD CONSTRAINT "AdmSavedCourse_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "AdmCourse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmEligibilityReport" ADD CONSTRAINT "AdmEligibilityReport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmEligibilityReport" ADD CONSTRAINT "AdmEligibilityReport_offeringId_fkey" FOREIGN KEY ("offeringId") REFERENCES "AdmOffering"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmEligibilityReport" ADD CONSTRAINT "AdmEligibilityReport_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AdmAcademicSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmRecommendationReport" ADD CONSTRAINT "AdmRecommendationReport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmConversation" ADD CONSTRAINT "AdmConversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmMessage" ADD CONSTRAINT "AdmMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "AdmConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmConsultant" ADD CONSTRAINT "AdmConsultant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmConsultantCategory" ADD CONSTRAINT "AdmConsultantCategory_consultantId_fkey" FOREIGN KEY ("consultantId") REFERENCES "AdmConsultant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmConsultantCategory" ADD CONSTRAINT "AdmConsultantCategory_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "AdmConsultCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmSlot" ADD CONSTRAINT "AdmSlot_consultantId_fkey" FOREIGN KEY ("consultantId") REFERENCES "AdmConsultant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmBooking" ADD CONSTRAINT "AdmBooking_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmBooking" ADD CONSTRAINT "AdmBooking_consultantId_fkey" FOREIGN KEY ("consultantId") REFERENCES "AdmConsultant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmBooking" ADD CONSTRAINT "AdmBooking_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "AdmSlot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmBooking" ADD CONSTRAINT "AdmBooking_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "AdmConsultCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmPayment" ADD CONSTRAINT "AdmPayment_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "AdmBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmReview" ADD CONSTRAINT "AdmReview_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "AdmBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmReview" ADD CONSTRAINT "AdmReview_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmReview" ADD CONSTRAINT "AdmReview_consultantId_fkey" FOREIGN KEY ("consultantId") REFERENCES "AdmConsultant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmStaff" ADD CONSTRAINT "AdmStaff_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "AdmTicket" ADD CONSTRAINT "AdmTicket_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- Reference data. Admins can edit or add to it later; existing rows are kept.
-- ---------------------------------------------------------------------------

-- Examination subjects. isUtme: offered in JAMB UTME; isOlevel: in WAEC/NECO.
INSERT INTO "AdmSubject" ("code", "name", "aliases", "isUtme", "isOlevel", "sortOrder") VALUES
  ('ENG', 'English Language', ARRAY['English', 'Use of English'], true, true, 1),
  ('MTH', 'Mathematics', ARRAY['Maths', 'General Mathematics'], true, true, 2),
  ('PHY', 'Physics', ARRAY[]::TEXT[], true, true, 3),
  ('CHM', 'Chemistry', ARRAY[]::TEXT[], true, true, 4),
  ('BIO', 'Biology', ARRAY[]::TEXT[], true, true, 5),
  ('AGR', 'Agricultural Science', ARRAY['Agriculture'], true, true, 6),
  ('FMT', 'Further Mathematics', ARRAY['Further Maths'], false, true, 7),
  ('ECO', 'Economics', ARRAY[]::TEXT[], true, true, 8),
  ('GOV', 'Government', ARRAY[]::TEXT[], true, true, 9),
  ('LIT', 'Literature in English', ARRAY['Literature', 'Lit-in-English'], true, true, 10),
  ('CRS', 'Christian Religious Studies', ARRAY['CRK', 'Christian Religious Knowledge'], true, true, 11),
  ('IRS', 'Islamic Studies', ARRAY['IRK', 'Islamic Religious Studies'], true, true, 12),
  ('GEO', 'Geography', ARRAY[]::TEXT[], true, true, 13),
  ('COM', 'Commerce', ARRAY[]::TEXT[], true, true, 14),
  ('ACC', 'Financial Accounting', ARRAY['Principles of Accounts', 'Accounting'], true, true, 15),
  ('HIS', 'History', ARRAY[]::TEXT[], true, true, 16),
  ('CIV', 'Civic Education', ARRAY[]::TEXT[], false, true, 17),
  ('FRE', 'French', ARRAY[]::TEXT[], true, true, 18),
  ('ARA', 'Arabic', ARRAY[]::TEXT[], true, true, 19),
  ('YOR', 'Yoruba', ARRAY[]::TEXT[], true, true, 20),
  ('IGB', 'Igbo', ARRAY[]::TEXT[], true, true, 21),
  ('HAU', 'Hausa', ARRAY[]::TEXT[], true, true, 22),
  ('MUS', 'Music', ARRAY[]::TEXT[], true, true, 23),
  ('ART', 'Fine Art', ARRAY['Visual Art', 'Fine Arts'], true, true, 24),
  ('HEC', 'Home Economics', ARRAY[]::TEXT[], true, true, 25),
  ('CMP', 'Computer Studies', ARRAY['Computer Science', 'ICT'], true, true, 26),
  ('PHE', 'Physical and Health Education', ARRAY['PHE'], true, true, 27),
  ('TDR', 'Technical Drawing', ARRAY[]::TEXT[], false, true, 28),
  ('FDN', 'Food and Nutrition', ARRAY[]::TEXT[], false, true, 29),
  ('DPR', 'Data Processing', ARRAY[]::TEXT[], false, true, 30),
  ('ANH', 'Animal Husbandry', ARRAY[]::TEXT[], false, true, 31),
  ('MKT', 'Marketing', ARRAY[]::TEXT[], false, true, 32),
  ('BKP', 'Book Keeping', ARRAY[]::TEXT[], false, true, 33)
ON CONFLICT ("code") DO NOTHING;

-- Consultation categories.
INSERT INTO "AdmConsultCategory" ("id", "slug", "name", "description", "sortOrder") VALUES
  ('admcat_university', 'university-selection', 'University selection', 'Choosing institutions that fit your results, budget and location.', 1),
  ('admcat_course', 'course-selection', 'Course selection', 'Choosing a course that fits your subjects, grades and goals.', 2),
  ('admcat_jamb', 'jamb-result-analysis', 'JAMB result analysis', 'What your UTME score and subject scores mean for your options.', 3),
  ('admcat_postutme', 'post-utme-guidance', 'Post-UTME guidance', 'Preparing for screening and understanding aggregate scores.', 4),
  ('admcat_olevel', 'olevel-deficiency', 'O''Level deficiency guidance', 'What to do about a missing credit or an extra sitting.', 5),
  ('admcat_application', 'application-assistance', 'Admission application assistance', 'Help with portals, change of course or institution, and deadlines.', 6),
  ('admcat_de', 'direct-entry', 'Direct Entry guidance', 'Using A-Level, ND, NCE or IJMB results for admission.', 7),
  ('admcat_career', 'career-guidance', 'Career guidance', 'Where different courses lead and how to decide.', 8),
  ('admcat_general', 'general-counselling', 'General admission counselling', 'Anything else about getting admitted.', 9)
ON CONFLICT ("slug") DO NOTHING;

-- Academic sessions. 2026/2027 is the admission cycle in progress in December 2026.
INSERT INTO "AdmAcademicSession" ("id", "name", "startYear", "isCurrent") VALUES
  ('admses_2022', '2022/2023', 2022, false),
  ('admses_2023', '2023/2024', 2023, false),
  ('admses_2024', '2024/2025', 2024, false),
  ('admses_2025', '2025/2026', 2025, false),
  ('admses_2026', '2026/2027', 2026, true),
  ('admses_2027', '2027/2028', 2027, false)
ON CONFLICT ("startYear") DO NOTHING;
