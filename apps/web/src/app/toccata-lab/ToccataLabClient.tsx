"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  connectKaswareWallet,
  getKaswareProvider,
  readKaswareBalance,
  readKaswareNetwork,
  sendKaspaPayment,
  WalletAdapterError,
} from "@kaspa-actions/wallet-adapter";

import {
  loadClaimableRecords,
  saveClaimableRecord,
  updateClaimableStatus,
  type ClaimableStoreRecord,
} from "@/lib/claimable-store";
import {
  KASPA_ADDRESS_INPUT_PROPS,
  normalizeKaspaAddressInput,
  thrownMessage,
} from "@/lib/kaspa-address-input";
import {
  addAccountFreeEntry,
  createManageToken,
  hashManageTokenInBrowser,
} from "@/lib/account-free-store";
import { isSingleClaimableFundingUnlocked } from "@/lib/claimable-recovery-choice";
import {
  assertClaimableMatchesRecoveryTarget,
  createClaimableRecoveryBundle,
  parseClaimableRecoveryBundle,
  readClaimableRecoveryTarget,
  type ClaimableRecoveryRecord,
  type ClaimableRecoveryTarget,
} from "@/lib/claimable-recovery";
import {
  buildCompactClaimUrl,
  buildClaimableManageUrl,
  CLAIMABLE_COMPACT_HASH_PREFIX,
  CLAIMABLE_MANAGE_HASH_PREFIX,
  decodeClaimableFragmentPayload,
  decodeSharedClaimCode,
} from "@/lib/claimable-share";

import {
  TOCCATA_LAB_DEFAULT_AMOUNT_KAS,
  TOCCATA_LAB_MIN_KAS,
  TOCCATA_LAB_MIN_SOMPI,
} from "@/lib/toccata-lab-constants";
import { createToccataLabKeyPair, deriveToccataLabKeyPair } from "@/lib/toccata-lab-keys";
import {
  formatSompiForToccataLab,
  planToccataCanaryClaimFromNetKas,
  planToccataCanaryExpiry,
  TOCCATA_CANARY_DAA_PER_SECOND_ESTIMATE,
  TOCCATA_CANARY_DEFAULT_FEE_SOMPI,
  TOCCATA_CANARY_MIN_OUTPUT_SOMPI,
  type ToccataCanaryExpiryUnit,
} from "@/lib/toccata-lab-fee";
import { buildWalletLaunchUri } from "@/lib/wallet-uri";
import { KasAmountInput } from "../KasAmountInput";
import { KasFiatValue } from "../KasFiatValue";
import { SuccessHero } from "../SuccessHero";
import { ClaimableWhatIf } from "./ClaimableWhatIf";
import { FundingQrCode } from "@/lib/funding-qr";
import { parseSignupSource } from "@/lib/signup-source";

import { SESSION_EVENT } from "../BrandNav";
import { CreatorSignInGate } from "../CreatorSignInGate";
import { GrowthPrompt } from "../GrowthPrompt";
import { KasGamesHint } from "../KasGamesHint";
import { openWalletUri, telegramAuthHeaders } from "../telegram/telegram-mini-app";

import {
  buildClaimableSpendInBrowser,
  preloadClaimableBrowserSigner,
  type BrowserClaimableSpend,
} from "./claimable-browser";
import { singleClaimStage } from "./single-claim-stage";

type LabCapabilities = {
  missing: string[];
  ready: boolean;
  version: string;
};

export type ToccataLabClientProps = {
  /** Single links can be created without a KaspaLinks account (requires autoReturnEnabled). */
  anonymousEnabled?: boolean;
  /** New single links use the keyless auto-return script (docs/adr/0007). */
  autoReturnEnabled?: boolean;
  capabilities: LabCapabilities;
  enabled: boolean;
  /** Prefill from a bot command such as /claim 5 Coffee. */
  initialAmountKas?: string;
  initialMode?: ClaimableLinksInitialMode;
  initialPublicLink?: PublicClaimableLinkMetadata | null;
  /** The wallet a Telegram workspace saved once; still editable. */
  initialReturnAddress?: string;
  initialTitle?: string;
  requiredCapabilities: readonly string[];
  /** Inside the Telegram Mini App: share through Telegram, no web sign-in hints. */
  surface?: "telegram" | "web";
};

export type ClaimableLinksInitialMode = "claim" | "create" | "manage";

type DagInfoResponse =
  | {
      network: "mainnet";
      pastMedianTime: string;
      virtualDaaScore: string;
    }
  | {
      error: {
        code: string;
        message: string;
      };
    };

type ClaimableScriptResponse =
  | {
      script: {
        fundingAddress: string;
        linkPublicKey: string;
        network: "mainnet";
        redeemScriptHex: string;
        refundLockTime: string;
        refundPublicKey?: string;
        returnAddress?: string;
        scriptPublicKey: {
          script: string;
          version: number;
        };
        version?: 2;
        warning: string;
      };
      warning: string;
    }
  | {
      error: {
        code: string;
        message: string;
      };
    };

type FundingStatusResponse =
  | {
      funded: boolean;
      match: null | {
        amountSompi: string;
        blockTime: null | number;
        outputIndex: number;
        transactionId: string;
      };
      outputStatus: "funded_unspent" | "spent" | "unfunded";
      spent: boolean;
      registeredStatus: null | string;
      unmatchedOutputs: UnmatchedFundingOutput[];
      utxoScanAvailable: boolean;
    }
  | {
      error: {
        code: string;
        message: string;
      };
    };

type ClaimableSpend = BrowserClaimableSpend;

type ClaimableBroadcast = {
  submittedTransactionId: string;
  transactionId: string;
};

// The claimer's own success, kept in this browser so a reload still says
// "You claimed it" instead of "Someone already claimed this link".
type RememberedClaim = { broadcast: ClaimableBroadcast; destination: string };

function rememberedClaimKey(linkId: string): string {
  return `kaspalinks.claimed.${linkId}`;
}

function rememberClaim(linkId: string, claim: RememberedClaim): void {
  try {
    window.localStorage.setItem(rememberedClaimKey(linkId), JSON.stringify(claim));
  } catch {
    // Storage may be blocked; the success still shows until the page closes.
  }
}

function readRememberedClaim(linkId: string): null | RememberedClaim {
  try {
    const raw = window.localStorage.getItem(rememberedClaimKey(linkId));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<RememberedClaim>;
    const broadcast = value.broadcast;
    if (
      typeof value.destination !== "string" ||
      typeof broadcast?.submittedTransactionId !== "string" ||
      typeof broadcast.transactionId !== "string"
    ) {
      return null;
    }
    return { broadcast, destination: value.destination };
  } catch {
    return null;
  }
}

type ClaimableBroadcastResponse =
  | {
      broadcast: ClaimableBroadcast;
      mismatchRecovery?: boolean;
      warning: string;
    }
  | {
      error: {
        code: string;
        message: string;
      };
    };

type UnmatchedFundingOutput = {
  amountSompi: string;
  outputIndex: number;
  transactionId: string;
};

export type ClaimableLabStatus =
  | "draft"
  | "awaiting_funding"
  | "funded"
  | "shared"
  | "claimed"
  | "refundable"
  | "refunded"
  | "spent_unknown";

export type PublicClaimableLinkMetadata = {
  amountKas: string;
  amountSompi: string;
  claimPublicKey: string;
  createdAt: string;
  createdAtMs: number;
  description: string;
  feeKas: string;
  feeSompi: string;
  fundingAddress: string;
  fundingMatch: ClaimableLabLink["fundingMatch"];
  id: string;
  netClaimKas: string;
  redeemScriptHex: string;
  refundLockTime: string;
  scriptVersion?: number;
  status: ClaimableLabStatus;
  title: string;
  validFor: string;
};

type ClaimableLabLink = {
  amountKas: string;
  amountSompi: string;
  claimCode: string;
  claimPublicKey: string;
  createdAt: string;
  createdAtMs: number;
  description: string;
  feeKas: string;
  feeSompi: string;
  fundingMatch: null | {
    amountSompi: string;
    blockTime: null | number;
    outputIndex: number;
    transactionId: string;
  };
  fundingAddress: null | string;
  id: string;
  /** Account-free only: private token that lets an account adopt the link later. */
  manageToken?: string;
  netClaimKas: string;
  redeemScriptHex: null | string;
  refundCode: string;
  refundLockTime: string;
  refundPublicKey: string;
  /** v2 only: where unclaimed KAS returns automatically after expiry. */
  returnAddress?: string;
  scriptPublicKey: null | {
    script: string;
    version: number;
  };
  /** 2 = keyless auto-return (no refund key); missing or 1 = classic refund key. */
  scriptVersion?: number;
  status: ClaimableLabStatus;
  title: string;
  validFor: string;
};

type ClaimableLabSharePayload = {
  amountKas: string;
  amountSompi: string;
  claimCode: string;
  claimPublicKey: string;
  createdAt: string;
  createdAtMs: number;
  description?: string;
  feeKas: string;
  feeSompi: string;
  fundingAddress: string;
  fundingMatch: NonNullable<ClaimableLabLink["fundingMatch"]>;
  id: string;
  netClaimKas: string;
  redeemScriptHex: string;
  refundLockTime: string;
  title?: string;
  validFor: string;
  version: 1;
};

type ClaimableLabManagePayload = {
  amountKas: string;
  amountSompi: string;
  createdAt: string;
  createdAtMs: number;
  description?: string;
  feeKas: string;
  feeSompi: string;
  fundingAddress: string;
  fundingMatch: NonNullable<ClaimableLabLink["fundingMatch"]>;
  id: string;
  netClaimKas: string;
  redeemScriptHex: string;
  refundCode: string;
  refundLockTime: string;
  refundPublicKey: string;
  title?: string;
  validFor: string;
  version: 1;
};

const CLAIMABLE_LAB_HASH_PREFIX = "lab-claim=";
// A funding tx whose change output is smaller than this trips Kaspa's
// storage-mass rule. Used only to warn the user before they try to fund.
const TOCCATA_FUNDING_SAFE_CHANGE_SOMPI = 20_000_000n; // 0.2 KAS
const CLAIMABLE_BROADCAST_TIMEOUT_MS = 65_000;
const FUNDING_AUTO_CHECK_MS = 5_000;
const FUNDING_ADDRESS_PENDING = "Funding address is generated when the link is created.";
const DEFAULT_CLAIMABLE_TITLE = "New claimable link";
const DEFAULT_CLAIMABLE_DESCRIPTION = "Claim this Kaspa link to your own mainnet address.";
const CLAIMABLE_TITLE_MAX_LENGTH = 80;
const CLAIMABLE_DESCRIPTION_MAX_LENGTH = 180;

function readCreatorAuthHeaders(): Record<string, string> | null {
  if (typeof window === "undefined") return null;
  const token = window.sessionStorage.getItem("kaspa-actions:creator-token") ?? "";
  const username = window.sessionStorage.getItem("kaspa-actions:creator-username") ?? "";
  if (!token || !username) return null;
  return {
    "content-type": "application/json",
    "x-creator-token": token,
    "x-creator-username": username,
  };
}

async function registerClaimableLinkInDb(
  link: ClaimableLabLink,
  // Inside the Telegram Mini App: binds the link to the chat's workspace.
  ownerHeaders: Record<string, string> = {},
): Promise<void> {
  const headers = readCreatorAuthHeaders();
  if (!link.fundingAddress || !link.redeemScriptHex) {
    throw new Error("This claimable link is missing its funding script.");
  }
  const autoReturn = link.scriptVersion === 2;
  if (!headers && !autoReturn) {
    throw new Error("Creator session is required to register this claimable link.");
  }
  const manageTokenHash =
    !headers && link.manageToken ? await hashManageTokenInBrowser(link.manageToken) : undefined;
  const response = await fetch(headers ? "/api/creator/claimable-links" : "/api/claimable-links", {
    body: JSON.stringify({
      claimPublicKey: link.claimPublicKey,
      description: link.description,
      feeSompi: link.feeSompi,
      fundingAddress: link.fundingAddress,
      linkKey: link.id,
      amountSompi: link.amountSompi,
      redeemScriptHex: link.redeemScriptHex,
      refundLockTime: link.refundLockTime,
      ...(autoReturn
        ? { returnAddress: link.returnAddress, scriptVersion: 2 }
        : { refundPublicKey: link.refundPublicKey }),
      // Fixed Growth Prompt label only (allowlisted), never personal data.
      ...(headers
        ? {}
        : {
            manageTokenHash,
            source:
              parseSignupSource(new URLSearchParams(window.location.search).get("utm_source")) ??
              undefined,
          }),
      title: link.title,
    }),
    headers: headers ?? { ...ownerHeaders, "content-type": "application/json" },
    method: "POST",
  });
  const body = (await response.json()) as { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(body.error?.message ?? "Could not register claimable link.");
  }
}

// Account-free links have no encrypted vault. Keep the unfinished link for this
// tab only, so a wallet app switch on mobile does not lose the claim link.
const ANONYMOUS_DRAFT_STORAGE_KEY = "kaspa-links:claimable-anonymous-draft";

function writeAnonymousDraft(link: ClaimableLabLink): void {
  try {
    window.sessionStorage.setItem(ANONYMOUS_DRAFT_STORAGE_KEY, JSON.stringify(link));
  } catch {
    // Storage can be unavailable (private mode); the link still works in memory.
  }
}

function clearAnonymousDraft(): void {
  try {
    window.sessionStorage.removeItem(ANONYMOUS_DRAFT_STORAGE_KEY);
  } catch {
    // Nothing stored.
  }
}

function readAnonymousDraft(): ClaimableLabLink | null {
  try {
    const raw = window.sessionStorage.getItem(ANONYMOUS_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ClaimableLabLink>;
    if (
      value.scriptVersion !== 2 ||
      typeof value.id !== "string" ||
      typeof value.claimCode !== "string" ||
      typeof value.fundingAddress !== "string" ||
      typeof value.redeemScriptHex !== "string"
    ) {
      return null;
    }
    return value as ClaimableLabLink;
  } catch {
    return null;
  }
}

function toClaimableStoreRecord(
  link: ClaimableLabLink,
  claimUrl: string,
  manageUrl: string,
): ClaimableStoreRecord {
  return {
    id: link.id,
    title: link.title,
    description: link.description,
    amountKas: link.amountKas,
    netClaimKas: link.netClaimKas,
    feeKas: link.feeKas,
    fundingAddress: link.fundingAddress ?? "",
    refundLockTime: link.refundLockTime,
    validFor: link.validFor,
    status: link.status,
    createdAt: link.createdAt,
    createdAtMs: link.createdAtMs,
    claimUrl,
    manageUrl,
    ...(link.claimCode ? { claimCode: link.claimCode } : {}),
    ...(link.refundCode ? { refundCode: link.refundCode } : {}),
    updatedAtMs: Date.now(),
  };
}

function toClaimableRecoveryRecord(link: ClaimableLabLink): ClaimableRecoveryRecord {
  if (!link.fundingAddress || !link.redeemScriptHex || !link.refundCode) {
    throw new Error("This link is missing private recovery data.");
  }
  return {
    amountKas: link.amountKas,
    amountSompi: link.amountSompi,
    claimPublicKey: link.claimPublicKey,
    createdAt: link.createdAt,
    createdAtMs: link.createdAtMs,
    description: link.description,
    feeKas: link.feeKas,
    feeSompi: link.feeSompi,
    fundingAddress: link.fundingAddress,
    fundingMatch: link.fundingMatch,
    id: link.id,
    netClaimKas: link.netClaimKas,
    redeemScriptHex: link.redeemScriptHex,
    refundCode: link.refundCode,
    refundLockTime: link.refundLockTime,
    refundPublicKey: link.refundPublicKey,
    status: link.status === "draft" ? "awaiting_funding" : link.status,
    title: link.title,
    validFor: link.validFor,
  };
}

function fromClaimableRecoveryRecord(link: ClaimableRecoveryRecord): ClaimableLabLink {
  return {
    ...link,
    claimCode: "",
    scriptPublicKey: null,
  };
}

export function ToccataLabClient({
  anonymousEnabled = false,
  autoReturnEnabled = false,
  capabilities,
  enabled,
  initialAmountKas,
  initialMode = "create",
  initialPublicLink = null,
  initialReturnAddress = "",
  initialTitle = "",
  surface = "web",
}: ToccataLabClientProps) {
  const accountFree = autoReturnEnabled && anonymousEnabled;
  const [amountKas, setAmountKas] = useState(initialAmountKas ?? TOCCATA_LAB_DEFAULT_AMOUNT_KAS);
  const [returnAddress, setReturnAddress] = useState(initialReturnAddress);
  const [returnAddressLoading, setReturnAddressLoading] = useState(false);
  const [returnSending, setReturnSending] = useState(false);
  const [returnError, setReturnError] = useState("");
  const [returnTransactionIds, setReturnTransactionIds] = useState<string[]>([]);
  const [currentDaaScore, setCurrentDaaScore] = useState("");
  const [currentDaaLoadedAtMs, setCurrentDaaLoadedAtMs] = useState<null | number>(null);
  const [timerNowMs, setTimerNowMs] = useState(() => Date.now());
  const [expiryValue, setExpiryValue] = useState("24");
  const [expiryUnit, setExpiryUnit] = useState<ToccataCanaryExpiryUnit>("hours");
  const [feeKas, setFeeKas] = useState(formatSompiForToccataLab(TOCCATA_CANARY_DEFAULT_FEE_SOMPI));
  // Empty means the defaults; normalizeLabTitle/Description fill them in on create.
  const [linkTitle, setLinkTitle] = useState(initialTitle);
  const [linkDescription, setLinkDescription] = useState("");
  const [labLink, setLabLink] = useState<ClaimableLabLink | null>(null);
  const [claimOnlyView, setClaimOnlyView] = useState(initialMode === "claim");
  const [manageOnlyView, setManageOnlyView] = useState(initialMode === "manage");
  const [recoveryBackupSkippedAt, setRecoveryBackupSkippedAt] = useState<null | string>(null);
  const [recoverySkipConfirmed, setRecoverySkipConfirmed] = useState(false);
  const [recoveryExportedAt, setRecoveryExportedAt] = useState<null | string>(null);
  const [recoveryTarget, setRecoveryTarget] = useState<ClaimableRecoveryTarget | null>(null);
  const [createdDialog, setCreatedDialog] = useState<"setup" | "skip-backup" | null>(null);
  const [claimLinkCopied, setClaimLinkCopied] = useState(false);
  const [creatorSignedIn, setCreatorSignedIn] = useState<null | boolean>(null);
  const [claimDestination, setClaimDestination] = useState("");
  const [manualClaimCode, setManualClaimCode] = useState("");
  const [, setClaimSpend] = useState<ClaimableSpend | null>(null);
  const [claimBroadcast, setClaimBroadcast] = useState<ClaimableBroadcast | null>(null);
  const [claimSendError, setClaimSendError] = useState("");
  const [, setClaimSendNotice] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [, setFundingAutoChecking] = useState(false);
  const [fundingChecking, setFundingChecking] = useState(false);
  const [, setFundingLastCheckedAt] = useState<null | number>(null);
  const [refundDestination, setRefundDestination] = useState("");
  const [refundSpend, setRefundSpend] = useState<ClaimableSpend | null>(null);
  const [refundBroadcast, setRefundBroadcast] = useState<ClaimableBroadcast | null>(null);
  const [refundSendError, setRefundSendError] = useState("");
  const [refundSendNotice, setRefundSendNotice] = useState("");
  const [unmatchedFundingOutputs, setUnmatchedFundingOutputs] = useState<UnmatchedFundingOutput[]>(
    [],
  );
  const [unmatchedRefundSpend, setUnmatchedRefundSpend] = useState<ClaimableSpend | null>(null);
  const [unmatchedRecoveryTxId, setUnmatchedRecoveryTxId] = useState("");
  const [adoptingOutputId, setAdoptingOutputId] = useState("");
  const [broadcasting, setBroadcasting] = useState<"claim" | "refund" | null>(null);
  const [fundingWithKasware, setFundingWithKasware] = useState(false);
  const [isTouchOnly, setIsTouchOnly] = useState<null | boolean>(null);
  const [spendBuilding, setSpendBuilding] = useState<"claim" | "refund" | null>(null);
  const recoveryInputRef = useRef<HTMLInputElement>(null);
  const fundingScrollPending = useRef(false);
  const [, setFundingScrollRequest] = useState(0);

  useEffect(() => {
    if (!fundingScrollPending.current) return;
    const panel = document.getElementById("single-claimable-funding");
    if (!panel) return;
    fundingScrollPending.current = false;
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  const spendPlanResult = useMemo(() => {
    try {
      return {
        error: "",
        plan: planToccataCanaryClaimFromNetKas({
          feeKas,
          netAmountKas: amountKas,
        }),
      };
    } catch (inputError) {
      return {
        error: (inputError as Error).message,
        plan: null,
      };
    }
  }, [amountKas, feeKas]);

  const expiryPlanResult = useMemo(() => {
    try {
      return {
        error: "",
        plan: planToccataCanaryExpiry({
          currentDaaScore,
          durationValue: expiryValue,
          unit: expiryUnit,
        }),
      };
    } catch (inputError) {
      return {
        error: (inputError as Error).message,
        plan: null,
      };
    }
  }, [currentDaaScore, expiryUnit, expiryValue]);

  const spendPlan = spendPlanResult.plan;
  const expiryPlan = expiryPlanResult.plan;
  const claimUrl = useMemo(() => buildLabClaimUrl(labLink), [labLink]);
  const claimUrlPreview = claimUrl ? previewLabClaimUrl(claimUrl) : "";
  const manageUrl = useMemo(() => buildLabManageUrl(labLink), [labLink]);

  useEffect(() => {
    setUnmatchedFundingOutputs([]);
    setUnmatchedRefundSpend(null);
    setUnmatchedRecoveryTxId("");
    setAdoptingOutputId("");
  }, [labLink?.id]);

  useEffect(() => {
    // Persist creator-created claimable links to THIS browser only (non-custodial)
    // so they appear in /my-links and can be reopened or refunded later. Skip links
    // opened via a claim or manage link — those are not "mine" to list.
    if (claimOnlyView || manageOnlyView || !labLink) return;
    if (!readCreatorAuthHeaders()) {
      if (labLink.scriptVersion !== 2) return;
      writeAnonymousDraft(labLink);
      // Once funded, list it under "Created in this browser" so it survives closing
      // the tab and can move into an account later.
      if (claimUrl && labLink.manageToken) {
        void addAccountFreeEntry({
          amountKas: labLink.netClaimKas,
          claimUrl,
          createdAt: labLink.createdAt,
          kind: "claim",
          linkKey: labLink.id,
          manageToken: labLink.manageToken,
          title: labLink.title,
          vaultRecord: toClaimableStoreRecord(labLink, claimUrl, ""),
        });
      }
      return;
    }
    void saveClaimableRecord(toClaimableStoreRecord(labLink, claimUrl, manageUrl)).catch(() => {
      setError(
        "Private recovery could not be encrypted in this browser. Copy and store the private refund link before funding.",
      );
    });
  }, [labLink, claimUrl, manageUrl, claimOnlyView, manageOnlyView]);

  useEffect(() => {
    const check = () => setCreatorSignedIn(readCreatorAuthHeaders() !== null);
    check();
    window.addEventListener(SESSION_EVENT, check);
    window.addEventListener("focus", check);
    window.addEventListener("storage", check);
    return () => {
      window.removeEventListener(SESSION_EVENT, check);
      window.removeEventListener("focus", check);
      window.removeEventListener("storage", check);
    };
  }, []);
  const fundingWalletUri = useMemo(() => buildFundingWalletUri(labLink), [labLink]);
  const linkFunded = labLink?.status === "funded" || labLink?.status === "shared";
  // Before a link exists, describe the script new links will use.
  const isAutoReturn = labLink ? labLink.scriptVersion === 2 : autoReturnEnabled;
  // v2 links have no refund key to protect: nothing to back up before funding.
  const recoveryReadyForFunding =
    isAutoReturn || isSingleClaimableFundingUnlocked(recoveryExportedAt, recoveryBackupSkippedAt);
  const shareReady = linkFunded && (claimOnlyView || manageOnlyView || recoveryReadyForFunding);

  useEffect(() => {
    if (!createdDialog) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setRecoverySkipConfirmed(false);
      setCreatedDialog((current) => (current === "skip-backup" ? "setup" : null));
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [createdDialog]);
  const projectedDaaScore = useMemo(
    () => projectDaaScore(currentDaaScore, currentDaaLoadedAtMs, timerNowMs),
    [currentDaaLoadedAtMs, currentDaaScore, timerNowMs],
  );
  const refundTiming = useMemo(
    () => calculateRefundTiming(currentDaaScore, projectedDaaScore, labLink?.refundLockTime ?? ""),
    [currentDaaScore, projectedDaaScore, labLink?.refundLockTime],
  );
  const singleStage = singleClaimStage({
    autoReturn: isAutoReturn,
    recoveryReady: recoveryReadyForFunding,
    status: labLink?.status ?? null,
    windowEnded: refundTiming.unlocked,
  });
  const singleSteps = isAutoReturn ? ["Pay", "Share"] : ["Save recovery", "Pay", "Share"];
  const singleStepIndex =
    singleStage === "save"
      ? 0
      : singleStage === "fund" || singleStage === "expired_unfunded"
        ? singleSteps.indexOf("Pay")
        : singleStage === "done"
          ? singleSteps.length
          : singleSteps.length - 1;
  const refundCompleted = labLink?.status === "refunded" || refundBroadcast !== null;
  const claimPathClosed = labLink?.status === "claimed" || labLink?.status === "spent_unknown";
  const refundAvailable = labLink?.status === "refundable";
  const refundFlowSteps = [
    {
      label: "Open refund",
      state: labLink ? "done" : "active",
      text: "Load the private refund link in this browser.",
    },
    {
      label: "Wait for expiry",
      state:
        refundCompleted || claimPathClosed || refundAvailable
          ? "done"
          : labLink
            ? "active"
            : "locked",
      text: "Refund becomes available after the claim window closes.",
    },
    {
      label: refundCompleted ? "Refunded" : claimPathClosed ? "Closed" : "Refund",
      state: refundCompleted || claimPathClosed ? "done" : refundAvailable ? "active" : "locked",
      text: refundCompleted
        ? "The refund transaction was broadcast to Kaspa."
        : claimPathClosed
          ? labLink?.status === "claimed"
            ? "The Kaspa was already claimed."
            : "The funding output was already spent."
          : "Send the unclaimed KAS back to a wallet you verify.",
    },
  ] as const;

  useEffect(() => {
    if (initialMode === "manage") {
      setRecoveryTarget(readClaimableRecoveryTarget(window.location.search));
    }
    const manageLink = parseLabManageLinkFromHash();
    const loadedLink = manageLink ?? parseLabClaimLinkFromHash(initialPublicLink);
    if (!loadedLink) return;

    const queryView = new URLSearchParams(window.location.search).get("view");
    const isManage = manageLink !== null || initialMode === "manage" || queryView === "manage";
    setLabLink(loadedLink);
    setAmountKas(loadedLink.netClaimKas);
    setFeeKas(loadedLink.feeKas || formatSompiForToccataLab(BigInt(loadedLink.feeSompi)));
    setLinkTitle(loadedLink.title);
    setLinkDescription(loadedLink.description);
    setManageOnlyView(isManage);
    setClaimOnlyView(!isManage && (initialMode === "claim" || queryView === "claim"));
    setClaimSpend(null);
    setRefundSpend(null);
    setClaimBroadcast(null);
    setRefundBroadcast(null);
    setClaimSendError("");
    setClaimSendNotice("");
    setRefundSendError("");
    setRefundSendNotice("");
    setRecoveryBackupSkippedAt(null);
    setRecoverySkipConfirmed(false);
    setRecoveryExportedAt(null);
    setNotice(
      isManage
        ? "Refund link loaded. Once the claim window expires you can send the unclaimed KAS back to your own address."
        : "This Kaspa link is ready to claim — enter your wallet address below.",
    );
  }, [initialMode, initialPublicLink]);

  useEffect(() => {
    if (initialMode !== "create" || window.location.hash || readCreatorAuthHeaders()) return;
    const draft = readAnonymousDraft();
    if (!draft) return;
    setLabLink(draft);
    setAmountKas(draft.netClaimKas);
    setFeeKas(draft.feeKas);
    setLinkTitle(draft.title);
    setLinkDescription(draft.description);
    setReturnAddress(draft.returnAddress ?? "");
    setNotice("Your unfinished claimable link was restored in this tab.");
  }, [initialMode]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    setIsTouchOnly(window.matchMedia("(pointer: coarse)").matches);
  }, []);

  useEffect(() => {
    if (!labLink) return;

    const shouldPreload =
      claimOnlyView ||
      manageOnlyView ||
      labLink.status === "funded" ||
      labLink.status === "shared" ||
      labLink.status === "refundable";
    if (!shouldPreload) return;

    const warmSigner = () => {
      void preloadClaimableBrowserSigner().catch(() => {
        // The explicit prepare action will surface a real error. Preload is only
        // a latency optimization for the browser WASM signer.
      });
    };

    const idleId = window.requestIdleCallback?.(warmSigner, { timeout: 1_500 });
    if (idleId === undefined) {
      const timer = window.setTimeout(warmSigner, 250);
      return () => window.clearTimeout(timer);
    }

    return () => window.cancelIdleCallback?.(idleId);
  }, [claimOnlyView, labLink?.id, labLink?.status, manageOnlyView]);

  const claimAlreadyClosed =
    labLink?.status === "claimed" ||
    labLink?.status === "refunded" ||
    labLink?.status === "spent_unknown";
  const claimWindowExpired = labLink?.status === "refundable";

  // A reload after claiming shows this browser's own success again.
  useEffect(() => {
    if (!claimOnlyView || !labLink || labLink.status !== "claimed" || claimBroadcast) return;
    const remembered = readRememberedClaim(labLink.id);
    if (!remembered) return;
    setClaimBroadcast(remembered.broadcast);
    setClaimDestination(remembered.destination);
  }, [claimBroadcast, claimOnlyView, labLink]);

  useEffect(() => {
    if (
      !labLink?.refundLockTime ||
      (claimAlreadyClosed && unmatchedFundingOutputs.length === 0) ||
      labLink.status === "refundable"
    ) {
      return;
    }

    const timer = window.setInterval(() => {
      setTimerNowMs(Date.now());
    }, 1_000);

    return () => window.clearInterval(timer);
  }, [
    claimAlreadyClosed,
    labLink?.id,
    labLink?.refundLockTime,
    labLink?.status,
    unmatchedFundingOutputs.length,
  ]);

  useEffect(() => {
    if (!labLink?.refundLockTime || (claimAlreadyClosed && unmatchedFundingOutputs.length === 0))
      return;

    void fetchCurrentDaaScore({ quiet: true });
    const timer = window.setInterval(() => {
      void fetchCurrentDaaScore({ quiet: true });
    }, 30_000);

    return () => window.clearInterval(timer);
  }, [
    claimAlreadyClosed,
    labLink?.id,
    labLink?.refundLockTime,
    labLink?.status,
    unmatchedFundingOutputs.length,
  ]);

  useEffect(() => {
    if (!labLink?.fundingMatch) return;
    if (!refundTiming.unlocked) return;
    if (claimAlreadyClosed || labLink.status === "refundable") return;

    setClaimSpend(null);
    setLabLink((current) =>
      current?.id === labLink.id &&
      current.fundingMatch &&
      (current.status === "funded" || current.status === "shared")
        ? { ...current, status: "refundable" }
        : current,
    );
    setNotice(
      labLink.scriptVersion === 2
        ? "Claim window has expired. Unclaimed KAS returns to the sender automatically."
        : "Claim window has expired. The creator refund path is now available.",
    );
  }, [
    labLink?.fundingMatch?.outputIndex,
    labLink?.fundingMatch?.transactionId,
    labLink?.id,
    labLink?.status,
    claimAlreadyClosed,
    refundTiming.unlocked,
  ]);

  useEffect(() => {
    if (!labLink?.fundingAddress || labLink.status !== "awaiting_funding") {
      setFundingAutoChecking(false);
      return;
    }

    setFundingAutoChecking(true);
    const initial = window.setTimeout(() => {
      void checkFundingStatus({ auto: true, quiet: true });
    }, 1_500);
    const timer = window.setInterval(() => {
      void checkFundingStatus({ auto: true, quiet: true });
    }, FUNDING_AUTO_CHECK_MS);

    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
    // checkFundingStatus intentionally reads the latest labLink state; keeping
    // this effect keyed to status avoids a new interval on every poll result.
  }, [labLink?.amountSompi, labLink?.fundingAddress, labLink?.id, labLink?.status]);

  useEffect(() => {
    if (!manageOnlyView || !labLink?.fundingAddress || labLink.status === "awaiting_funding") {
      return;
    }
    void checkFundingStatus({ auto: true, quiet: true });
  }, [labLink?.fundingAddress, labLink?.id, labLink?.status, manageOnlyView]);

  useEffect(() => {
    if (!labLink?.fundingAddress || !labLink.fundingMatch) return;
    if (labLink.status !== "funded" && labLink.status !== "shared") return;

    void checkFundingStatus({ auto: true, quiet: true });
    const timer = window.setInterval(() => {
      void checkFundingStatus({ auto: true, quiet: true });
    }, FUNDING_AUTO_CHECK_MS);

    return () => window.clearInterval(timer);
  }, [
    labLink?.fundingAddress,
    labLink?.fundingMatch?.outputIndex,
    labLink?.fundingMatch?.transactionId,
    labLink?.id,
    labLink?.status,
  ]);

  useEffect(() => {
    if (!labLink?.fundingAddress || labLink.status !== "awaiting_funding") return;

    const checkWhenVisible = () => {
      if (document.visibilityState === "visible") {
        void checkFundingStatus({ auto: true, quiet: false });
      }
    };

    window.addEventListener("focus", checkWhenVisible);
    document.addEventListener("visibilitychange", checkWhenVisible);

    return () => {
      window.removeEventListener("focus", checkWhenVisible);
      document.removeEventListener("visibilitychange", checkWhenVisible);
    };
  }, [labLink?.fundingAddress, labLink?.id, labLink?.status]);

  async function fetchCurrentDaaScore(options: { quiet?: boolean } = {}): Promise<null | string> {
    if (!options.quiet) {
      setError("");
      setNotice("");
    }

    try {
      const response = await fetch("/api/toccata-lab/dag-info");
      const body = (await response.json()) as DagInfoResponse;

      if (!response.ok || "error" in body) {
        if (!options.quiet) {
          setError("error" in body ? body.error.message : "Could not fetch current DAA score.");
        }
        return null;
      }

      setCurrentDaaScore(body.virtualDaaScore);
      setCurrentDaaLoadedAtMs(Date.now());
      if (!options.quiet) {
        setNotice(`Current DAA score loaded: ${body.virtualDaaScore}.`);
      }
      return body.virtualDaaScore;
    } catch {
      if (!options.quiet) {
        setError("Could not reach the DAA score endpoint.");
      }
      return null;
    }
  }

  async function createLabLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setNotice("");
    setCreatedDialog(null);

    if (!enabled) {
      setError("Claimable links are disabled on this deployment.");
      return;
    }

    if (!capabilities.ready) {
      setError("The Toccata SDK capability gate is not ready.");
      return;
    }

    const signedIn = readCreatorAuthHeaders() !== null;
    if (!signedIn && !accountFree) {
      setError(
        "Sign in as a creator first so this link is saved to your account and shows up in My Links.",
      );
      return;
    }
    const useAutoReturn = autoReturnEnabled;
    const normalizedReturnAddress = returnAddress.trim().toLowerCase();
    if (useAutoReturn && !/^kaspa:[a-z0-9]{40,90}$/.test(normalizedReturnAddress)) {
      setError(
        "Enter your own mainnet kaspa: wallet address so unclaimed KAS can come back to you.",
      );
      return;
    }

    // Always anchor the refund expiry to a FRESH DAA score. Reusing a
    // possibly-stale currentDaaScore (left over from a previous link, or
    // loaded minutes ago) puts refundLockTime behind the live projected
    // score, so a brand-new link can read as already expired the moment it is
    // created. The quiet fetch also refreshes currentDaaLoadedAtMs, keeping
    // the on-screen countdown projection consistent with the anchor.
    const daaScore = await fetchCurrentDaaScore({ quiet: true });
    if (!daaScore) {
      setError("Could not load a current DAA score to anchor the claim window. Try again.");
      return;
    }

    let nextSpendPlan: NonNullable<typeof spendPlan>;
    let nextExpiryPlan: NonNullable<typeof expiryPlan>;

    try {
      nextSpendPlan = planToccataCanaryClaimFromNetKas({
        feeKas,
        netAmountKas: amountKas,
      });
      nextExpiryPlan = planToccataCanaryExpiry({
        currentDaaScore: daaScore,
        durationValue: expiryValue,
        unit: expiryUnit,
      });
    } catch (createError) {
      setError((createError as Error).message);
      return;
    }

    if (!nextSpendPlan.meetsMinimumOutput) {
      setError(
        `Net claim output must stay above ${nextSpendPlan.minimumOutputKas} KAS after fees.`,
      );
      return;
    }

    const claimKey = createToccataLabKeyPair();
    // v2 has no refund key at all: the script itself returns unclaimed KAS.
    const refundKey = useAutoReturn ? null : createToccataLabKeyPair();
    const manageToken = signedIn ? null : createManageToken();
    const title = normalizeLabTitle(linkTitle);
    const scriptResponse = await fetch("/api/toccata-lab/claimable-script", {
      body: JSON.stringify(
        refundKey
          ? {
              linkPublicKey: claimKey.xOnlyPublicKey,
              refundLockTime: nextExpiryPlan.refundLockTime.toString(),
              refundPublicKey: refundKey.xOnlyPublicKey,
            }
          : {
              feeSompi: nextSpendPlan.feeSompi.toString(),
              linkPublicKey: claimKey.xOnlyPublicKey,
              refundLockTime: nextExpiryPlan.refundLockTime.toString(),
              returnAddress: normalizedReturnAddress,
              version: 2,
            },
      ),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const scriptBody = (await scriptResponse.json()) as ClaimableScriptResponse;
    if (!scriptResponse.ok || "error" in scriptBody) {
      setError(
        "error" in scriptBody
          ? scriptBody.error.message
          : "Could not derive claimable funding address.",
      );
      return;
    }

    const id = `lab-${Date.now().toString(36)}-${randomToken("").slice(0, 8)}`;
    const createdAt = new Date();
    const description = normalizeLabDescription(linkDescription);

    const nextLink: ClaimableLabLink = {
      amountKas: nextSpendPlan.utxoKas,
      amountSompi: nextSpendPlan.utxoSompi.toString(),
      claimCode: claimKey.privateKey,
      claimPublicKey: claimKey.xOnlyPublicKey,
      createdAt: createdAt.toISOString(),
      createdAtMs: createdAt.getTime(),
      description,
      feeKas: nextSpendPlan.feeKas,
      fundingAddress: scriptBody.script.fundingAddress,
      fundingMatch: null,
      feeSompi: nextSpendPlan.feeSompi.toString(),
      id,
      ...(manageToken ? { manageToken } : {}),
      netClaimKas: nextSpendPlan.netOutputKas,
      redeemScriptHex: scriptBody.script.redeemScriptHex,
      refundCode: refundKey?.privateKey ?? "",
      refundLockTime: nextExpiryPlan.refundLockTime.toString(),
      refundPublicKey: refundKey?.xOnlyPublicKey ?? "",
      ...(refundKey
        ? {}
        : { returnAddress: scriptBody.script.returnAddress ?? normalizedReturnAddress }),
      scriptPublicKey: scriptBody.script.scriptPublicKey,
      scriptVersion: refundKey ? 1 : 2,
      status: "awaiting_funding",
      title,
      validFor: nextExpiryPlan.durationLabel,
    };
    try {
      await registerClaimableLinkInDb(
        nextLink,
        surface === "telegram" ? telegramAuthHeaders() : undefined,
      );
    } catch (registrationError) {
      setError(
        registrationError instanceof Error
          ? registrationError.message
          : "Could not register claimable link.",
      );
      return;
    }
    if (signedIn) {
      try {
        // Do not expose the funding address until the browser-only keys have
        // been durably encrypted for this creator session.
        await saveClaimableRecord(toClaimableStoreRecord(nextLink, "", ""));
      } catch {
        setError(
          "Private recovery could not be encrypted in this browser. The link was not opened for funding.",
        );
        return;
      }
    } else {
      writeAnonymousDraft(nextLink);
    }
    setLabLink(nextLink);
    setLinkTitle(title);
    setLinkDescription(description);
    setClaimSpend(null);
    setRefundSpend(null);
    setClaimBroadcast(null);
    setRefundBroadcast(null);
    setClaimSendError("");
    setClaimSendNotice("");
    setRefundSendError("");
    setRefundSendNotice("");
    setRecoveryBackupSkippedAt(null);
    setRecoverySkipConfirmed(false);
    setRecoveryExportedAt(null);
    setReturnTransactionIds([]);
    setReturnError("");
    // The card below now shows the next step, so no extra notice.
    setNotice("");
    if (refundKey) {
      setCreatedDialog("setup");
    } else {
      scrollToSingleClaimableFunding();
    }
  }

  // Leaves the current link (it stays in My Links or "Created in this browser")
  // and shows an empty form again.
  function startAnotherLink() {
    clearAnonymousDraft();
    setLabLink(null);
    setLinkTitle("");
    setLinkDescription("");
    setClaimSpend(null);
    setRefundSpend(null);
    setClaimBroadcast(null);
    setRefundBroadcast(null);
    setReturnTransactionIds([]);
    setReturnError("");
    setUnmatchedFundingOutputs([]);
    setRecoveryExportedAt(null);
    setRecoveryBackupSkippedAt(null);
    setRecoverySkipConfirmed(false);
    setCreatedDialog(null);
    setError("");
    setNotice("");
    window.scrollTo({ top: 0 });
  }

  async function copyClaimLink() {
    if (!claimUrl || !shareReady) return;
    setError("");
    try {
      await navigator.clipboard.writeText(claimUrl);
      // Confirm on the button itself; a page-wide notice pushed the card down.
      setClaimLinkCopied(true);
      window.setTimeout(() => setClaimLinkCopied(false), 1600);
    } catch {
      setError("Clipboard copy failed.");
    }
    setLabLink((current) =>
      current?.status === "funded" ? { ...current, status: "shared" } : current,
    );
  }

  // Claim links are bearer links: whoever opens one first can claim it. They are
  // shared privately; public drops belong in a giveaway (fair draw).
  async function shareClaimLinkPrivately() {
    if (!claimUrl || !shareReady || !labLink) return;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: labLink.title, url: claimUrl });
        setLabLink((current) =>
          current?.status === "funded" ? { ...current, status: "shared" } : current,
        );
        return;
      } catch (shareError) {
        if (shareError instanceof DOMException && shareError.name === "AbortError") return;
      }
    }
    await copyClaimLink();
  }

  // Telegram's own share sheet: the creator picks one contact and confirms there.
  function shareClaimLinkInTelegram() {
    if (!claimUrl || !shareReady || !labLink) return;
    const text = `${labLink.netClaimKas} KAS for you. Claim it with this link:`;
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(claimUrl)}&text=${encodeURIComponent(text)}`;
    const app = window.Telegram?.WebApp;
    if (app?.openTelegramLink) app.openTelegramLink(shareUrl);
    else window.open(shareUrl, "_blank", "noopener,noreferrer");
    setLabLink((current) =>
      current?.status === "funded" ? { ...current, status: "shared" } : current,
    );
  }

  async function fillAddressFromKasware(setAddress: (address: string) => void) {
    setError("");
    setReturnAddressLoading(true);
    try {
      const provider = getKaswareProvider();
      if (!provider) {
        setError("KasWare was not detected. Paste your wallet address instead.");
        return;
      }
      const connection = await connectKaswareWallet(provider);
      if (connection.network !== "mainnet") {
        setError("Switch KasWare to mainnet, then try again.");
        return;
      }
      const account = connection.accounts[0];
      if (!account) {
        setError("KasWare did not share an address. Paste your wallet address instead.");
        return;
      }
      setAddress(account);
    } catch {
      setError("Could not read your KasWare address. Paste it instead.");
    } finally {
      setReturnAddressLoading(false);
    }
  }

  async function returnNow() {
    if (!labLink) return;
    setReturnError("");
    setReturnSending(true);
    try {
      const response = await fetch(
        `/api/claimable-links/${encodeURIComponent(labLink.id)}/return`,
        { method: "POST" },
      );
      const body = (await response.json()) as {
        error?: { message?: string };
        returned?: boolean;
        transactionIds?: string[];
      };
      if (!response.ok) throw new Error(body.error?.message ?? "The return could not be sent.");
      if (body.returned && body.transactionIds?.length) {
        setReturnTransactionIds(body.transactionIds);
        setLabLink((current) => (current ? { ...current, status: "refunded" } : current));
        setNotice("Unclaimed KAS was sent back to the sender\u2019s wallet.");
      } else {
        setNotice("Nothing is left to return on this link.");
      }
    } catch (returnFailure) {
      setReturnError(
        returnFailure instanceof Error ? returnFailure.message : "The return could not be sent.",
      );
    } finally {
      setReturnSending(false);
    }
  }

  function loadManualClaimCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!initialPublicLink) {
      setError("This public claim link could not be found.");
      return;
    }

    try {
      const claimCode = decodeSharedClaimCode(manualClaimCode);
      setLabLink(hydratePublicClaimableLink(initialPublicLink, claimCode));
      setClaimOnlyView(true);
      setError("");
      setNotice("Claim code accepted locally. Verifying the funding output on-chain.");
    } catch (claimCodeError) {
      setError(claimCodeError instanceof Error ? claimCodeError.message : "Claim code is invalid.");
    }
  }

  async function copyManageLink() {
    if (!manageUrl) return;
    await copyText(
      manageUrl,
      "Refund link copied. Keep it private — it can refund the funds after expiry.",
    );
  }

  // Optional backup for auto-return links: the prepared keyless return, which
  // anyone can send with any Kaspa node after the claim window.
  async function downloadReturnFile() {
    if (!labLink) return;
    setError("");
    try {
      const response = await fetch(
        `/api/claimable-links/${encodeURIComponent(labLink.id)}/return-file`,
      );
      const body = (await response.json()) as { error?: { message?: string } };
      if (!response.ok)
        throw new Error(body.error?.message ?? "Could not prepare the return file.");
      downloadJson(`kaspa-links-return-${safeFilename(labLink.id)}.json`, body);
      setNotice(
        "Return file downloaded. It holds no secret and can only pay your wallet; you only need it if Kaspa Links is ever unavailable.",
      );
    } catch (fileError) {
      setError(
        fileError instanceof Error ? fileError.message : "Could not prepare the return file.",
      );
    }
  }

  async function downloadRecoveryFile() {
    if (!labLink) return;
    setError("");
    const exportedAt = new Date().toISOString();
    try {
      const bundle = createClaimableRecoveryBundle(toClaimableRecoveryRecord(labLink), exportedAt);
      downloadJson(
        `kaspa-links-${safeFilename(labLink.title)}-${safeFilename(labLink.id)}-private-recovery.json`,
        bundle,
      );
      setRecoveryBackupSkippedAt(null);
      setRecoverySkipConfirmed(false);
      setRecoveryExportedAt(exportedAt);
      try {
        await saveClaimableRecord({
          ...toClaimableStoreRecord(labLink, claimUrl, manageUrl),
          recoveryBackupSkippedAt: undefined,
          recoveryExportedAt: exportedAt,
        });
        setNotice("Private recovery bundle downloaded. Keep it private and offline.");
      } catch {
        setNotice(
          "Private recovery bundle downloaded. Its saved state could not be recorded in this browser, so keep the file safe.",
        );
      }
    } catch (recoveryError) {
      setError(
        recoveryError instanceof Error
          ? recoveryError.message
          : "Could not create the recovery bundle.",
      );
    }
  }

  // Asked for right after creating a link, before React has rendered the
  // funding card; the effect below scrolls once it exists. On a phone the
  // form is long, so without this the shorter funding card opens scrolled to
  // its bottom and "Open in wallet" sits above the screen.
  function scrollToSingleClaimableFunding() {
    fundingScrollPending.current = true;
    setFundingScrollRequest((value) => value + 1);
  }

  function openRecoverySkipWarning() {
    setRecoverySkipConfirmed(false);
    setCreatedDialog("skip-backup");
  }

  function returnToRecoverySetup() {
    setRecoverySkipConfirmed(false);
    setCreatedDialog("setup");
  }

  function closeCreatedDialog() {
    setRecoverySkipConfirmed(false);
    setCreatedDialog((current) => (current === "skip-backup" ? "setup" : null));
  }

  async function continueWithoutRecoveryBackup() {
    if (!labLink || !recoverySkipConfirmed) return;

    const skippedAt = new Date().toISOString();
    setRecoveryBackupSkippedAt(skippedAt);
    setRecoverySkipConfirmed(false);
    setCreatedDialog(null);
    setError("");

    try {
      await saveClaimableRecord({
        ...toClaimableStoreRecord(labLink, claimUrl, manageUrl),
        recoveryBackupSkippedAt: skippedAt,
        recoveryExportedAt: undefined,
      });
      setNotice(
        "Continuing without a recovery file. The refund key remains encrypted in this browser only; download a backup before funding if possible.",
      );
    } catch {
      setNotice(
        "Continuing without a recovery file. Do not clear this browser or lose your creator token; Kaspa Links cannot restore the refund key.",
      );
    }

    scrollToSingleClaimableFunding();
  }

  async function importRecoveryFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setError("");
    setNotice("");

    try {
      if (file.size > 250_000) throw new Error("Recovery file is unexpectedly large.");
      const bundle = parseClaimableRecoveryBundle(await readTextFile(file));
      assertClaimableMatchesRecoveryTarget(bundle.link, recoveryTarget);

      const scriptResponse = await fetch("/api/toccata-lab/claimable-script", {
        body: JSON.stringify({
          linkPublicKey: bundle.link.claimPublicKey,
          refundLockTime: bundle.link.refundLockTime,
          refundPublicKey: bundle.link.refundPublicKey,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const scriptBody = (await scriptResponse.json()) as ClaimableScriptResponse;
      if (!scriptResponse.ok || "error" in scriptBody) {
        throw new Error(
          "error" in scriptBody
            ? scriptBody.error.message
            : "Could not verify the recovery contract.",
        );
      }
      if (
        scriptBody.script.fundingAddress !== bundle.link.fundingAddress ||
        scriptBody.script.redeemScriptHex.toLowerCase() !==
          bundle.link.redeemScriptHex.toLowerCase()
      ) {
        throw new Error("Recovery file does not match its claimable contract.");
      }

      const recoveredLink: ClaimableLabLink = {
        ...fromClaimableRecoveryRecord(bundle.link),
        scriptPublicKey: scriptBody.script.scriptPublicKey,
      };
      setLabLink(recoveredLink);
      setAmountKas(recoveredLink.netClaimKas);
      setFeeKas(recoveredLink.feeKas);
      setLinkTitle(recoveredLink.title);
      setLinkDescription(recoveredLink.description);
      setManageOnlyView(true);
      setClaimOnlyView(false);
      setRecoveryBackupSkippedAt(null);
      setRecoverySkipConfirmed(false);
      setRecoveryExportedAt(bundle.exportedAt);
      setClaimSpend(null);
      setRefundSpend(null);
      setClaimBroadcast(null);
      setRefundBroadcast(null);
      setRefundSendError("");
      setRefundSendNotice("");

      try {
        const existingRecord = (await loadClaimableRecords()).find(
          (record) => record.id === recoveredLink.id,
        );
        const recoveredManageUrl = buildLabManageUrl(recoveredLink);
        await saveClaimableRecord({
          ...toClaimableStoreRecord(
            recoveredLink,
            existingRecord?.claimUrl ?? "",
            recoveredManageUrl || existingRecord?.manageUrl || "",
          ),
          recoveryExportedAt: bundle.exportedAt,
        });
        setNotice(
          `Recovered “${recoveredLink.title}” locally. The refund key was not uploaded. Checking its on-chain status now.`,
        );
      } catch {
        setNotice(
          `Recovered “${recoveredLink.title}” for this tab. The refund key was not uploaded; keep the recovery file safe.`,
        );
      }
    } catch (recoveryError) {
      setError(
        recoveryError instanceof Error
          ? recoveryError.message
          : "Could not import the recovery bundle.",
      );
    } finally {
      input.value = "";
    }
  }

  async function copyText(value: string, successMessage: string) {
    setError("");
    setNotice("");

    try {
      await navigator.clipboard.writeText(value);
      setNotice(successMessage);
    } catch {
      setError("Clipboard copy failed.");
    }
  }

  function updateLinkDescription(value: string) {
    const nextValue = value.slice(0, CLAIMABLE_DESCRIPTION_MAX_LENGTH);
    setLinkDescription(nextValue);
    setLabLink((current) =>
      current ? { ...current, description: normalizeLabDescription(nextValue) } : current,
    );
  }

  function updateLinkTitle(value: string) {
    const nextValue = value.slice(0, CLAIMABLE_TITLE_MAX_LENGTH);
    setLinkTitle(nextValue);
    setLabLink((current) =>
      current ? { ...current, title: normalizeLabTitle(nextValue) } : current,
    );
  }

  function openFundingWallet() {
    if (!fundingWalletUri) return;
    if (!recoveryReadyForFunding) {
      setError("Download the recovery bundle or confirm that you want to continue without one.");
      return;
    }
    setError("");
    setFundingAutoChecking(true);
    setNotice(
      "Opening your wallet with the exact funding amount. After sending, return here; this page will keep checking the funding address automatically.",
    );
    openWalletUri(fundingWalletUri);
  }

  async function fundWithKasware() {
    if (!labLink?.fundingAddress) return;
    if (!recoveryReadyForFunding) {
      setError("Download the recovery bundle or confirm that you want to continue without one.");
      return;
    }

    setError("");
    setNotice("");
    setFundingWithKasware(true);

    try {
      const provider = getKaswareProvider();
      if (!provider) {
        setError("KasWare was not detected. Use the QR code, copy URI, or open this on mobile.");
        return;
      }

      const network = await readKaswareNetwork(provider);
      if (network !== "mainnet") {
        setError(
          network === "unknown"
            ? "Could not verify KasWare network. Switch KasWare to mainnet and retry."
            : `Switch KasWare to mainnet before funding. It is currently on ${network}.`,
        );
        return;
      }

      let confirmedBalanceSompi: bigint | null = null;
      try {
        const balance = await readKaswareBalance(provider);
        confirmedBalanceSompi = balance ? BigInt(balance.confirmed) : null;
      } catch {
        confirmedBalanceSompi = null;
      }
      if (confirmedBalanceSompi !== null) {
        const fundingAmountSompi = BigInt(labLink.amountSompi);
        const spendFeeSompi = BigInt(labLink.feeSompi);
        if (confirmedBalanceSompi < fundingAmountSompi + spendFeeSompi) {
          setError(
            "KasWare's confirmed balance is lower than the funding amount plus fee. Top up the wallet and retry.",
          );
          return;
        }
        if (
          confirmedBalanceSompi - fundingAmountSompi - spendFeeSompi <
          TOCCATA_FUNDING_SAFE_CHANGE_SOMPI
        ) {
          setNotice(
            "Heads up: your KasWare balance leaves only a small change output, which can trip Kaspa's storage-mass limit. If funding is rejected, send from a wallet with a larger, consolidated balance.",
          );
        }
      }

      // KasWare's node WebSocket is sometimes not connected on the very first
      // sendKaspa and works on the next attempt ("WebSocket is not connected").
      // Auto-retry that transient case so the user does not have to reject and
      // try again by hand. Never retry a user rejection or any other error.
      let result: Awaited<ReturnType<typeof sendKaspaPayment>> | null = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          result = await sendKaspaPayment(provider, {
            amountSompi: BigInt(labLink.amountSompi),
            toAddress: labLink.fundingAddress,
          });
          break;
        } catch (attemptError) {
          const message =
            attemptError instanceof Error ? attemptError.message : String(attemptError);
          const transient = /not connected|websocket|rpc server/i.test(message);
          if (attempt < 3 && transient) {
            setNotice("KasWare is still connecting to the network — retrying…");
            await new Promise((resolve) => window.setTimeout(resolve, 1_200));
            continue;
          }
          throw attemptError;
        }
      }
      if (!result) {
        throw new WalletAdapterError("KasWare did not complete the funding transaction.", {
          code: "funding_failed",
        });
      }

      setNotice(
        result.txId
          ? `Funding transaction sent with KasWare: ${compactHex(result.txId)}. Waiting for the indexer to detect the exact funding output.`
          : "KasWare completed the wallet request without returning a transaction id. Waiting for the indexer to detect the exact funding output.",
      );
      setFundingAutoChecking(true);
      window.setTimeout(() => void checkFundingStatus({ auto: true, quiet: false }), 1_500);
      window.setTimeout(() => void checkFundingStatus({ auto: true, quiet: true }), 5_000);
    } catch (fundingError) {
      setError(
        fundingError instanceof WalletAdapterError
          ? fundingError.message
          : "KasWare did not complete the funding transaction.",
      );
    } finally {
      setFundingWithKasware(false);
    }
  }

  async function checkFundingStatus(options: { auto?: boolean; quiet?: boolean } = {}) {
    if (!labLink) return;

    if (!labLink.fundingAddress) {
      setError("No funding address available yet.");
      return;
    }

    if (!options.quiet) {
      setError("");
      setNotice("");
      setFundingChecking(true);
    }
    if (options.auto) {
      setFundingAutoChecking(true);
    }

    try {
      const response = await fetch("/api/toccata-lab/funding-status", {
        body: JSON.stringify({
          amountSompi: labLink.amountSompi,
          fundingAddress: labLink.fundingAddress,
          fundingOutputIndex: labLink.fundingMatch?.outputIndex,
          fundingTransactionId: labLink.fundingMatch?.transactionId,
          linkKey: labLink.id,
          notBefore: labLink.createdAtMs,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = (await response.json()) as FundingStatusResponse;
      setFundingLastCheckedAt(Date.now());

      if (!response.ok || "error" in body) {
        if (!options.quiet) {
          setError("error" in body ? body.error.message : "Could not check funding status.");
        }
        return;
      }

      setUnmatchedFundingOutputs(body.unmatchedOutputs);

      if (body.funded && body.match) {
        const registeredTerminalStatus =
          body.registeredStatus === "claimed" ||
          body.registeredStatus === "refunded" ||
          body.registeredStatus === "spent_unknown"
            ? body.registeredStatus
            : null;
        setLabLink((current) => {
          if (!current || current.id !== labLink.id) return current;

          return {
            ...current,
            fundingMatch: body.match,
            status: registeredTerminalStatus
              ? registeredTerminalStatus
              : body.spent
                ? "spent_unknown"
                : current.status === "awaiting_funding"
                  ? "funded"
                  : current.status,
          };
        });

        if (body.spent) {
          if (labLink) {
            void updateClaimableStatus(labLink.id, registeredTerminalStatus ?? "spent_unknown");
          }
          setClaimSpend(null);
          setRefundSpend(null);
          setFundingAutoChecking(false);
          setClaimSendError("");
          setClaimSendNotice(
            "This claim link has already been claimed or spent on-chain. It cannot be claimed again.",
          );
          if (!options.quiet) {
            setNotice("This funding output has already been spent. The claim link is closed.");
          }
          return;
        }

        setFundingAutoChecking(false);
        if (!options.quiet) {
          setNotice("Funding detected. The claim link can now be shared.");
        }
      } else if (!options.quiet) {
        setNotice(
          body.unmatchedOutputs.length > 0
            ? "A payment reached this address, but it does not match the required funding output. Review it below."
            : "No exact funding transaction detected yet.",
        );
      }
    } catch {
      if (!options.quiet) {
        setError("Could not reach the funding status endpoint.");
      }
    } finally {
      if (!options.quiet) {
        setFundingChecking(false);
      }
    }
  }

  async function copyFundingAddress() {
    if (!labLink?.fundingAddress) return;
    if (!recoveryReadyForFunding) {
      setError("Download the recovery bundle or confirm that you want to continue without one.");
      return;
    }
    await copyText(labLink.fundingAddress, "Funding address copied.");
  }

  async function copyFundingUri() {
    if (!fundingWalletUri) return;
    if (!recoveryReadyForFunding) {
      setError("Download the recovery bundle or confirm that you want to continue without one.");
      return;
    }
    await copyText(fundingWalletUri, "Funding wallet URI copied.");
  }

  function warmBrowserSigner() {
    void preloadClaimableBrowserSigner().catch(() => undefined);
  }

  async function buildLabSpend(mode: "claim" | "refund"): Promise<ClaimableSpend | null> {
    if (!labLink || !labLink.fundingAddress || !labLink.fundingMatch || !labLink.redeemScriptHex) {
      setError("Funding must be detected before a claim/refund transaction can be built.");
      return null;
    }

    const destinationAddress = normalizeKaspaAddressInput(
      mode === "claim" ? claimDestination : refundDestination,
    );
    const setModeError = mode === "claim" ? setClaimSendError : setRefundSendError;

    if (!destinationAddress) {
      const message =
        mode === "claim"
          ? "Enter the receiver destination address first."
          : "Enter your Kaspa address (where the refund should go) first.";
      setError(message);
      setModeError(message);
      return null;
    }

    if (!destinationAddress.startsWith("kaspa:")) {
      const looksLikeSecretCode = /^[0-9a-fA-F]{64}$/.test(destinationAddress);
      const message = looksLikeSecretCode
        ? mode === "refund"
          ? "That looks like your secret refund code, not an address. The refund code is already applied automatically in this browser — paste your own Kaspa wallet address (starts with kaspa:) here instead."
          : "That looks like a secret code, not an address. Paste the receiver's Kaspa wallet address (starts with kaspa:) here."
        : "Enter a valid Kaspa mainnet address that starts with kaspa:.";
      setError(message);
      setModeError(message);
      return null;
    }

    setError("");
    setNotice("");
    setModeError("");
    setBroadcastFeedback(mode, {
      error: "",
      notice:
        mode === "claim"
          ? "Preparing and signing the claim locally in this browser. First run can take a few seconds while the Kaspa signer loads."
          : "Preparing and signing the refund locally in this browser. First run can take a few seconds while the Kaspa signer loads.",
    });
    if (mode === "claim") {
      setClaimSpend(null);
      setClaimBroadcast(null);
    } else {
      setRefundSpend(null);
      setRefundBroadcast(null);
    }
    setSpendBuilding(mode);

    try {
      await paintNextFrame();
      const spend = await buildClaimableSpendInBrowser({
        destinationAddress,
        expectedFundingAddress: labLink.fundingAddress,
        feeSompi: labLink.feeSompi,
        fundingAmountSompi: labLink.fundingMatch.amountSompi,
        fundingOutputIndex: labLink.fundingMatch.outputIndex,
        fundingTransactionId: labLink.fundingMatch.transactionId,
        lockTime: mode === "refund" ? labLink.refundLockTime : "0",
        mode,
        privateKey: mode === "claim" ? labLink.claimCode : labLink.refundCode,
        redeemScriptHex: labLink.redeemScriptHex,
      });

      if (mode === "claim") {
        setClaimSpend(spend);
        setClaimBroadcast(null);
        setClaimSendError("");
        setClaimSendNotice('Claim is prepared. Press "Claim Kaspa to your address" to send it.');
      } else {
        setRefundSpend(spend);
        setRefundBroadcast(null);
        setRefundSendError("");
        setRefundSendNotice('Refund is prepared. Press "Send refund to Wallet" to broadcast it.');
      }
      setNotice(
        `${mode === "claim" ? "Claim" : "Refund"} transaction signed in this browser. Review it before broadcasting.`,
      );
      return spend;
    } catch (spendError) {
      const message = thrownMessage(spendError, `Could not build ${mode} transaction.`);
      setError(message);
      setModeError(message);
      return null;
    } finally {
      setSpendBuilding(null);
    }
  }

  // The receiver's single button: sign in this browser, then broadcast at once.
  async function claimNow() {
    const spend = await buildLabSpend("claim");
    if (spend) await broadcastLabSpend(spend);
  }

  async function prepareUnmatchedFundingRecovery(output: UnmatchedFundingOutput) {
    if (!labLink?.fundingAddress || !labLink.redeemScriptHex) return;
    if (!refundTiming.unlocked) {
      setRefundSendError(
        "Unexpected funding can be recovered only after the claim window expires.",
      );
      return;
    }
    const destinationAddress = refundDestination.trim();
    if (!destinationAddress.startsWith("kaspa:")) {
      setRefundSendError("Enter your valid Kaspa mainnet refund address first.");
      return;
    }

    setError("");
    setRefundSendError("");
    setRefundSendNotice("Preparing the recovery refund locally in this browser...");
    setUnmatchedRefundSpend(null);
    setUnmatchedRecoveryTxId("");
    setSpendBuilding("refund");
    try {
      await paintNextFrame();
      const spend = await buildClaimableSpendInBrowser({
        destinationAddress,
        expectedFundingAddress: labLink.fundingAddress,
        feeSompi: labLink.feeSompi,
        fundingAmountSompi: output.amountSompi,
        fundingOutputIndex: output.outputIndex,
        fundingTransactionId: output.transactionId,
        lockTime: labLink.refundLockTime,
        mode: "refund",
        privateKey: labLink.refundCode,
        redeemScriptHex: labLink.redeemScriptHex,
      });
      setUnmatchedRefundSpend(spend);
      setRefundSendNotice(
        'Recovery refund is prepared. Press "Recover unexpected payment" to send it.',
      );
    } catch (recoveryError) {
      const message =
        recoveryError instanceof Error
          ? recoveryError.message
          : "Could not prepare the recovery refund.";
      setError(message);
      setRefundSendError(message);
      setRefundSendNotice("");
    } finally {
      setSpendBuilding(null);
    }
  }

  async function adoptUnmatchedFundingAmount(output: UnmatchedFundingOutput) {
    if (
      !labLink ||
      labLink.status !== "awaiting_funding" ||
      labLink.fundingMatch ||
      refundTiming.unlocked
    ) {
      return;
    }
    const creatorHeaders = readCreatorAuthHeaders();
    if (!creatorHeaders) {
      setError("Sign in again before changing this claimable link amount.");
      return;
    }
    const outputId = `${output.transactionId}:${output.outputIndex}`;
    setAdoptingOutputId(outputId);
    setError("");
    try {
      const response = await fetch("/api/creator/claimable-links", {
        body: JSON.stringify({
          amountSompi: output.amountSompi,
          fundingOutputIndex: output.outputIndex,
          fundingTransactionId: output.transactionId,
          linkKey: labLink.id,
        }),
        headers: creatorHeaders,
        method: "PATCH",
      });
      const body = (await response.json()) as {
        claimableLink?: { amountSompi: string; status: string };
        error?: { message?: string };
      };
      if (!response.ok || !body.claimableLink) {
        throw new Error(body.error?.message ?? "Could not use the received amount for this link.");
      }

      const amountSompi = BigInt(output.amountSompi);
      const feeSompi = BigInt(labLink.feeSompi);
      const amountKas = formatSompiForToccataLab(amountSompi);
      const netClaimKas = formatSompiForToccataLab(amountSompi - feeSompi);
      setLabLink((current) =>
        current?.id === labLink.id
          ? {
              ...current,
              amountKas,
              amountSompi: output.amountSompi,
              fundingMatch: { ...output, blockTime: null },
              netClaimKas,
              status: "funded",
            }
          : current,
      );
      setAmountKas(netClaimKas);
      setRecoveryExportedAt(null);
      setUnmatchedFundingOutputs((current) =>
        current.filter(
          (candidate) =>
            candidate.transactionId !== output.transactionId ||
            candidate.outputIndex !== output.outputIndex,
        ),
      );
      setNotice(
        `Received amount adopted. The claim link now pays ${netClaimKas} KAS after the ${labLink.feeKas} KAS fee. Download the updated recovery bundle before sharing.`,
      );
    } catch (adoptionError) {
      setError(
        adoptionError instanceof Error
          ? adoptionError.message
          : "Could not use the received amount for this link.",
      );
    } finally {
      setAdoptingOutputId("");
    }
  }

  async function broadcastLabSpend(spend: ClaimableSpend) {
    setError("");
    setNotice("");
    setBroadcastFeedback(spend.mode, {
      error: "",
      notice: `Sending signed ${spend.mode} transaction to Kaspa...`,
    });
    setBroadcasting(spend.mode);

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => {
      controller.abort();
    }, CLAIMABLE_BROADCAST_TIMEOUT_MS);

    try {
      const response = await fetch("/api/toccata-lab/claimable-broadcast", {
        body: JSON.stringify({
          expectedTransactionId: spend.transactionId,
          linkKey: labLink?.id,
          transactionSafeJson: spend.transactionSafeJson,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        signal: controller.signal,
      });
      const body = await readClaimableBroadcastResponse(response);

      if (!response.ok || "error" in body) {
        const message =
          "error" in body ? body.error.message : `Could not broadcast ${spend.mode} transaction.`;
        if (markAlreadyAcceptedSpend(spend, message)) {
          return;
        }
        setError(message);
        setBroadcastFeedback(spend.mode, {
          error: message,
          notice: "",
        });
        return;
      }

      const mismatchRecovery =
        body.mismatchRecovery === true || isUnmatchedRefundSpend(spend, labLink);
      if (mismatchRecovery) {
        setUnmatchedFundingOutputs((current) =>
          current.filter(
            (output) =>
              output.transactionId !== spend.fundingTransactionId ||
              output.outputIndex !== spend.fundingOutputIndex,
          ),
        );
        setUnmatchedRefundSpend(null);
        setUnmatchedRecoveryTxId(body.broadcast.submittedTransactionId);
      } else if (spend.mode === "claim") {
        setClaimBroadcast(body.broadcast);
        if (labLink) {
          rememberClaim(labLink.id, { broadcast: body.broadcast, destination: claimDestination });
        }
        setLabLink((current) => (current ? { ...current, status: "claimed" } : current));
        if (labLink) void updateClaimableStatus(labLink.id, "claimed");
      } else {
        setRefundBroadcast(body.broadcast);
        setLabLink((current) => (current ? { ...current, status: "refunded" } : current));
        if (labLink) void updateClaimableStatus(labLink.id, "refunded");
      }
      setNotice(
        mismatchRecovery
          ? `Unexpected payment recovered: ${compactHex(body.broadcast.submittedTransactionId)}.`
          : `${spend.mode === "claim" ? "Claim" : "Refund"} transaction broadcast: ${compactHex(
              body.broadcast.submittedTransactionId,
            )}.`,
      );
      setBroadcastFeedback(spend.mode, {
        error: "",
        notice: mismatchRecovery
          ? `Unexpected payment recovered to your address: ${compactHex(
              body.broadcast.submittedTransactionId,
            )}.`
          : `${spend.mode === "claim" ? "Claim" : "Refund"} sent to Kaspa: ${compactHex(
              body.broadcast.submittedTransactionId,
            )}.`,
      });
    } catch (broadcastError) {
      const message =
        broadcastError instanceof DOMException && broadcastError.name === "AbortError"
          ? "Broadcast timed out before the server returned a result. The transaction may not have reached Kaspa; retry with a freshly prepared transaction."
          : broadcastError instanceof Error && broadcastError.message
            ? broadcastError.message
            : `Could not reach the ${spend.mode} broadcast endpoint.`;
      if (markAlreadyAcceptedSpend(spend, message)) {
        return;
      }
      setError(message);
      setBroadcastFeedback(spend.mode, {
        error: message,
        notice: "",
      });
    } finally {
      window.clearTimeout(timeoutId);
      setBroadcasting(null);
    }
  }

  function setBroadcastFeedback(
    mode: "claim" | "refund",
    feedback: { error: string; notice: string },
  ) {
    if (mode === "claim") {
      setClaimSendError(feedback.error);
      setClaimSendNotice(feedback.notice);
      return;
    }

    setRefundSendError(feedback.error);
    setRefundSendNotice(feedback.notice);
  }

  async function copySpendJson(spend: ClaimableSpend) {
    await copyText(spend.transactionSafeJson, `${spend.mode} transaction JSON copied.`);
  }

  function markAlreadyAcceptedSpend(spend: ClaimableSpend, message: string): boolean {
    if (!isConsensusAlreadyAcceptedMessage(message)) return false;

    const broadcast = {
      submittedTransactionId: spend.transactionId,
      transactionId: spend.transactionId,
    };
    const mismatchRecovery = isUnmatchedRefundSpend(spend, labLink);

    if (mismatchRecovery) {
      setUnmatchedFundingOutputs((current) =>
        current.filter(
          (output) =>
            output.transactionId !== spend.fundingTransactionId ||
            output.outputIndex !== spend.fundingOutputIndex,
        ),
      );
      setUnmatchedRefundSpend(null);
      setUnmatchedRecoveryTxId(spend.transactionId);
    } else if (spend.mode === "claim") {
      setClaimBroadcast(broadcast);
      if (labLink) rememberClaim(labLink.id, { broadcast, destination: claimDestination });
      setClaimSpend(null);
      setLabLink((current) => (current ? { ...current, status: "claimed" } : current));
      if (labLink) void updateClaimableStatus(labLink.id, "claimed");
    } else {
      setRefundBroadcast(broadcast);
      setLabLink((current) => (current ? { ...current, status: "refunded" } : current));
      if (labLink) void updateClaimableStatus(labLink.id, "refunded");
    }

    setError("");
    setBroadcastFeedback(spend.mode, {
      error: "",
      notice: mismatchRecovery
        ? `Recovery was already accepted by Kaspa: ${compactHex(spend.transactionId)}.`
        : `${spend.mode === "claim" ? "Claim" : "Refund"} was already accepted by Kaspa: ${compactHex(
            spend.transactionId,
          )}.`,
    });
    setNotice(
      mismatchRecovery
        ? "The unexpected payment recovery was already accepted by Kaspa."
        : `${spend.mode === "claim" ? "Claim" : "Refund"} was already accepted by Kaspa. The status has been updated.`,
    );
    return true;
  }

  if (!claimOnlyView && !manageOnlyView && creatorSignedIn === null) {
    return (
      <section className="card creator-auth-check">
        <p className="muted">Checking creator session...</p>
      </section>
    );
  }

  if (!claimOnlyView && !manageOnlyView && !creatorSignedIn && !accountFree) {
    return (
      <CreatorSignInGate
        description="A creator profile is required so the link can be registered safely and managed later. No email is required."
        label="Claimable link"
        nextPath="/claim/create/single"
        title="Sign in to create a Claimable Link"
      />
    );
  }

  return (
    <div
      className={`claimable-lab-layout ${claimOnlyView ? "is-claim-view" : ""} ${manageOnlyView ? "is-manage-view" : ""} ${!claimOnlyView && !manageOnlyView ? `is-create-view${labLink ? " has-link" : ""}` : ""}`}
    >
      {manageOnlyView ? (
        <section className="claimable-flow-strip is-refund-flow" aria-label="Refund flow">
          {refundFlowSteps.map((step, index) => (
            <article className={`claimable-flow-item is-${step.state}`} key={step.label}>
              <span>{index + 1}</span>
              <div>
                <strong>{step.label}</strong>
                <p>{step.text}</p>
              </div>
            </article>
          ))}
        </section>
      ) : null}

      {!claimOnlyView && (error || notice) ? (
        <div className="claimable-lab-feedback" aria-live="polite">
          {error ? <p className="error-text">{error}</p> : <p className="muted">{notice}</p>}
        </div>
      ) : null}

      {createdDialog && labLink && !claimOnlyView && !manageOnlyView ? (
        <div
          className="batch-wallet-modal-backdrop"
          onMouseDown={(event) => {
            if (event.currentTarget === event.target) closeCreatedDialog();
          }}
          role="presentation"
        >
          <section
            aria-labelledby="single-claimable-created-dialog-title"
            aria-modal="true"
            className={`batch-wallet-modal batch-created-dialog single-claimable-created-dialog${
              createdDialog === "skip-backup" ? " is-backup-warning" : ""
            }`}
            role="dialog"
          >
            <button
              aria-label="Close claimable link dialog"
              className="batch-wallet-modal-close"
              onClick={closeCreatedDialog}
              type="button"
            >
              ×
            </button>
            <span aria-hidden="true" className="batch-created-dialog-mark">
              {createdDialog === "skip-backup" ? "!" : "1"}
            </span>
            <span className="label">
              {createdDialog === "skip-backup" ? "Recovery warning" : "Link setup created"}
            </span>
            <h2 id="single-claimable-created-dialog-title">
              {createdDialog === "skip-backup"
                ? "Continue without a backup?"
                : "Protect your refund before funding."}
            </h2>
            <p>
              {createdDialog === "skip-backup"
                ? "Without the recovery file, unclaimed KAS can be refunded only while this browser still has the encrypted refund key and your creator token. If browser data, the token, or this device is lost, Kaspa Links cannot recover the funds."
                : "Download the private recovery bundle, or explicitly continue with recovery limited to this browser."}
            </p>
            {createdDialog === "skip-backup" ? (
              <label className="claimable-backup-risk-check">
                <input
                  checked={recoverySkipConfirmed}
                  onChange={(event) => setRecoverySkipConfirmed(event.target.checked)}
                  type="checkbox"
                />
                <span>
                  I understand that the refund may become permanently unavailable without this
                  backup.
                </span>
              </label>
            ) : null}
            <div className="batch-wallet-modal-actions batch-created-dialog-actions">
              {createdDialog === "setup" ? (
                <>
                  <button
                    autoFocus
                    className="btn btn-primary"
                    onClick={() => void downloadRecoveryFile()}
                    type="button"
                  >
                    {recoveryExportedAt ? "Download again" : "Download recovery bundle"}
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      if (!recoveryExportedAt) {
                        openRecoverySkipWarning();
                        return;
                      }
                      setCreatedDialog(null);
                      scrollToSingleClaimableFunding();
                    }}
                    type="button"
                  >
                    {recoveryExportedAt ? "Continue to funding" : "Continue without backup"}
                  </button>
                  <button className="btn" onClick={closeCreatedDialog} type="button">
                    Close
                  </button>
                </>
              ) : (
                <>
                  <button className="btn" onClick={returnToRecoverySetup} type="button">
                    Back to download
                  </button>
                  <button
                    className="btn btn-danger"
                    disabled={!recoverySkipConfirmed}
                    onClick={() => void continueWithoutRecoveryBackup()}
                    type="button"
                  >
                    Continue without backup
                  </button>
                </>
              )}
            </div>
          </section>
        </div>
      ) : null}

      <input
        accept="application/json,.json"
        hidden
        onChange={(event) => void importRecoveryFile(event)}
        ref={recoveryInputRef}
        type="file"
      />

      <div className="claimable-lab-grid">
        {!claimOnlyView && !manageOnlyView ? (
          !labLink ? (
            <div className="batch-drop-single">
              <section className="card claimable-lab-panel">
                <form className="claimable-lab-form batch-drop-form" onSubmit={createLabLink}>
                  <div className="grid-two">
                    <div>
                      <label className="label" htmlFor="claimable-amount">
                        Amount for the recipient
                      </label>
                      <KasAmountInput
                        id="claimable-amount"
                        min={TOCCATA_LAB_MIN_KAS}
                        onChange={(nextKas) => setAmountKas(nextKas.replace(",", "."))}
                        value={amountKas}
                      />
                    </div>
                    <div>
                      <label className="label" htmlFor="claimable-title">
                        Name <span className="muted">(optional)</span>
                      </label>
                      <input
                        id="claimable-title"
                        maxLength={CLAIMABLE_TITLE_MAX_LENGTH}
                        onChange={(event) => updateLinkTitle(event.target.value)}
                        placeholder="Gift for the first claimant"
                        value={linkTitle}
                      />
                    </div>
                  </div>
                  <div className="grid-two">
                    <div>
                      <label className="label" htmlFor="claimable-expiry">
                        Claim window
                      </label>
                      <input
                        id="claimable-expiry"
                        inputMode="numeric"
                        onChange={(event) => setExpiryValue(event.target.value)}
                        value={expiryValue}
                      />
                    </div>
                    <div>
                      <label className="label" htmlFor="claimable-expiry-unit">
                        Unit
                      </label>
                      <select
                        id="claimable-expiry-unit"
                        onChange={(event) =>
                          setExpiryUnit(event.target.value as ToccataCanaryExpiryUnit)
                        }
                        value={expiryUnit}
                      >
                        <option value="hours">Hours</option>
                        <option value="days">Days</option>
                        <option value="minutes">Minutes</option>
                      </select>
                    </div>
                  </div>

                  {autoReturnEnabled ? (
                    <div>
                      <label className="label" htmlFor="claimable-return-address">
                        Your wallet address
                      </label>
                      <input
                        id="claimable-return-address"
                        {...KASPA_ADDRESS_INPUT_PROPS}
                        onChange={(event) => setReturnAddress(event.target.value.trim())}
                        placeholder="kaspa:your-own-wallet-address"
                        value={returnAddress}
                      />
                      <p className="muted">
                        If nobody claims the link in time, the KAS goes back here automatically. Use
                        your own wallet, not an exchange deposit address.
                      </p>
                      {isTouchOnly === false ? (
                        <button
                          className="btn"
                          disabled={returnAddressLoading}
                          onClick={() => void fillAddressFromKasware(setReturnAddress)}
                          type="button"
                        >
                          {returnAddressLoading ? "Asking KasWare..." : "Use my KasWare address"}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <details className="batch-drop-options">
                    <summary>More options: description, network fee</summary>
                    <div>
                      <label className="label" htmlFor="claimable-description">
                        Description
                      </label>
                      <textarea
                        id="claimable-description"
                        maxLength={CLAIMABLE_DESCRIPTION_MAX_LENGTH}
                        onChange={(event) => updateLinkDescription(event.target.value)}
                        placeholder={DEFAULT_CLAIMABLE_DESCRIPTION}
                        rows={2}
                        value={linkDescription}
                      />
                    </div>
                    <div>
                      <label className="label" htmlFor="claimable-fee">
                        Network fee (KAS)
                      </label>
                      <input
                        id="claimable-fee"
                        inputMode="decimal"
                        onChange={(event) => setFeeKas(event.target.value.replace(",", "."))}
                        value={feeKas}
                      />
                      <p className="muted">
                        Paid once when the link is claimed or returned. Default{" "}
                        {formatSompiForToccataLab(TOCCATA_CANARY_DEFAULT_FEE_SOMPI)} KAS.
                      </p>
                    </div>
                  </details>

                  {spendPlan ? (
                    <div className="batch-drop-total" aria-live="polite">
                      <span>You send once</span>
                      <strong>{spendPlan.utxoKas} KAS</strong>
                      <KasFiatValue amountKas={spendPlan.utxoKas} inline />
                      <small>
                        The recipient gets {spendPlan.netOutputKas} KAS.{" "}
                        {autoReturnEnabled
                          ? `If nobody claims it within ${expiryPlan?.durationLabel ?? `${expiryValue} ${expiryUnit}`}, it comes back to you.`
                          : `You can refund it after ${expiryPlan?.durationLabel ?? `${expiryValue} ${expiryUnit}`}.`}
                      </small>
                    </div>
                  ) : null}
                  {autoReturnEnabled ? <ClaimableWhatIf kind="link" /> : null}

                  {!enabled ? (
                    <p className="notice notice-warn">
                      Claimable links are disabled on this deployment.
                    </p>
                  ) : null}
                  {spendPlanResult.error ? (
                    <p className="error-text">{spendPlanResult.error}</p>
                  ) : null}
                  {expiryPlanResult.error && currentDaaScore ? (
                    <p className="error-text">{expiryPlanResult.error}</p>
                  ) : null}

                  <button
                    className="btn btn-primary"
                    disabled={!enabled || !capabilities.ready || !spendPlan}
                    type="submit"
                  >
                    Create link
                  </button>
                  {!creatorSignedIn && accountFree && surface !== "telegram" ? (
                    <p className="muted">
                      No account needed. Optional:{" "}
                      <Link href="/sign-in?next=%2Fclaim%2Fcreate" prefetch={false}>
                        sign in
                      </Link>{" "}
                      to see this link in My Links later.
                    </p>
                  ) : null}
                </form>
              </section>
              {!autoReturnEnabled && surface !== "telegram" ? (
                <button
                  className="batch-drop-text-link"
                  onClick={() => recoveryInputRef.current?.click()}
                  type="button"
                >
                  Recover an existing link
                </button>
              ) : null}
            </div>
          ) : (
            <section
              className="card claimable-lab-panel batch-drop-panel"
              id="single-claimable-funding"
            >
              <header className="batch-drop-heading">
                <div>
                  <span className="label">Claim link</span>
                  <h2 className="form-section-heading">{labLink.title}</h2>
                  <p className="muted">
                    {labLink.netClaimKas} KAS for the recipient
                    {singleStage === "share" && refundTiming.remainingLabel
                      ? ` · claimable for about ${refundTiming.remainingLabel}`
                      : singleStage === "returning" || singleStage === "refund"
                        ? " · claim window ended"
                        : singleStage === "done"
                          ? ""
                          : ` · claim window ${labLink.validFor}`}
                  </p>
                </div>
              </header>

              <ol
                aria-label="Claim link progress"
                className="studio-steps batch-drop-steps"
                style={{ gridTemplateColumns: `repeat(${singleSteps.length}, 1fr)` }}
              >
                {singleSteps.map((label, index) => (
                  <li
                    className={
                      index < singleStepIndex
                        ? "is-done"
                        : index === singleStepIndex
                          ? "is-current"
                          : ""
                    }
                    key={label}
                  >
                    <span className="studio-step-dot">
                      {index < singleStepIndex ? "✓" : index + 1}
                    </span>
                    {label}
                  </li>
                ))}
              </ol>

              {unmatchedFundingOutputs.length > 0 ? (
                <div className="claimable-unmatched-funding notice notice-critical">
                  <span className="label">Payment amount does not match</span>
                  <strong>
                    {unmatchedFundingOutputs.length} separate unexpected payment
                    {unmatchedFundingOutputs.length === 1 ? "" : "s"} detected
                  </strong>
                  <p>
                    This link still expects exactly {labLink.amountKas} KAS. Do not send the
                    difference: every payment creates a separate on-chain output and amounts are
                    never combined automatically. Before sharing, a single link can instead adopt
                    one valid received amount.
                  </p>
                  <div className="claimable-unmatched-list">
                    {unmatchedFundingOutputs.map((output) => {
                      const recoverable = isFundingOutputRecoverable(
                        output.amountSompi,
                        labLink.feeSompi,
                      );
                      const outputId = `${output.transactionId}:${output.outputIndex}`;
                      const canAdopt =
                        labLink.status === "awaiting_funding" &&
                        !labLink.fundingMatch &&
                        !refundTiming.unlocked &&
                        BigInt(output.amountSompi) >= TOCCATA_LAB_MIN_SOMPI;
                      return (
                        <div className="claimable-unmatched-row" key={outputId}>
                          <div>
                            <strong>
                              {formatSompiForToccataLab(BigInt(output.amountSompi))} KAS
                            </strong>
                            <p className="value-mono">
                              {compactHex(output.transactionId)}:{output.outputIndex}
                            </p>
                          </div>
                          <a
                            href={kaspaStreamTransactionUrl(output.transactionId)}
                            rel="noreferrer"
                            target="_blank"
                          >
                            View transaction
                          </a>
                          {canAdopt ? (
                            <button
                              className="btn btn-primary"
                              disabled={adoptingOutputId !== ""}
                              onClick={() => void adoptUnmatchedFundingAmount(output)}
                              type="button"
                            >
                              {adoptingOutputId === outputId
                                ? "Updating link..."
                                : "Use this amount"}
                            </button>
                          ) : isAutoReturn ? (
                            <span className="muted">Returns automatically after expiry</span>
                          ) : (
                            <button
                              className="btn"
                              disabled={
                                !refundTiming.unlocked || !recoverable || spendBuilding === "refund"
                              }
                              onClick={() => void prepareUnmatchedFundingRecovery(output)}
                              type="button"
                            >
                              {refundTiming.unlocked ? "Prepare recovery" : "Recover after expiry"}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <p>
                    {isAutoReturn
                      ? "Every payment that is not claimed goes back to your wallet automatically after expiry."
                      : refundTiming.unlocked
                        ? "Enter your own Kaspa address below, then prepare and broadcast the browser-signed recovery refund."
                        : `The refund path unlocks after the claim window${
                            refundTiming.remainingLabel
                              ? ` in about ${refundTiming.remainingLabel}`
                              : ""
                          }. Keep the private refund link safe.`}
                  </p>
                  {refundTiming.unlocked && !isAutoReturn ? (
                    <>
                      <label className="label" htmlFor="unexpected-refund-address">
                        Your Kaspa refund address
                      </label>
                      <input
                        id="unexpected-refund-address"
                        {...KASPA_ADDRESS_INPUT_PROPS}
                        onChange={(event) => setRefundDestination(event.target.value.trim())}
                        placeholder="kaspa:your-own-wallet-address"
                        value={refundDestination}
                      />
                    </>
                  ) : null}
                  {unmatchedRefundSpend ? (
                    <div className="claimable-spend-result">
                      <span className="label">Recovery ready</span>
                      <p>
                        Return amount:{" "}
                        {formatSompiForToccataLab(BigInt(unmatchedRefundSpend.outputAmountSompi))}{" "}
                        KAS
                      </p>
                      <button
                        className="btn btn-primary"
                        disabled={broadcasting === "refund"}
                        onClick={() => void broadcastLabSpend(unmatchedRefundSpend)}
                        type="button"
                      >
                        {broadcasting === "refund" ? "Recovering..." : "Recover unexpected payment"}
                      </button>
                    </div>
                  ) : null}
                  {refundSendError ? <p className="error-text">{refundSendError}</p> : null}
                  {refundSendNotice ? <p className="success-text">{refundSendNotice}</p> : null}
                  {unmatchedRecoveryTxId ? (
                    <p>
                      Recovery sent:{" "}
                      <a
                        href={kaspaStreamTransactionUrl(unmatchedRecoveryTxId)}
                        rel="noreferrer"
                        target="_blank"
                      >
                        {compactHex(unmatchedRecoveryTxId)}
                      </a>
                    </p>
                  ) : null}
                </div>
              ) : null}

              {singleStage === "save" ? (
                <div className="batch-drop-card">
                  <strong>Save your recovery file</strong>
                  <p>
                    It is the only way to refund unclaimed KAS from another device. Keep it private.
                    The payment details appear once it is saved.
                  </p>
                  <div className="claimable-action-row">
                    <button
                      className="btn btn-primary"
                      onClick={() => void downloadRecoveryFile()}
                      type="button"
                    >
                      Download recovery file
                    </button>
                    <button className="btn" onClick={openRecoverySkipWarning} type="button">
                      Continue without backup
                    </button>
                  </div>
                </div>
              ) : null}

              {singleStage === "fund" ? (
                <div className="batch-drop-card batch-lab-funding-callout">
                  <div className="batch-lab-funding-amount">
                    <span>Send exactly</span>
                    <strong>{labLink.amountKas} KAS</strong>
                  </div>
                  <div className="batch-funding-watch" aria-live="polite">
                    <span className="claimable-spinner" aria-hidden="true" />
                    <div>
                      <strong>Watching for your payment</strong>
                      <p>This page continues by itself once the payment confirms.</p>
                      {/* Without an account the claim code lives only in this tab. */}
                      {creatorSignedIn ? null : (
                        <p>
                          Keep this screen open until then. A link that is not paid now cannot be
                          paid later; you would have to create a new one.
                        </p>
                      )}
                    </div>
                    <button
                      className="btn btn-sm"
                      disabled={fundingChecking}
                      onClick={() => void checkFundingStatus()}
                      type="button"
                    >
                      {fundingChecking ? "Checking…" : "Check now"}
                    </button>
                  </div>
                  <code className="batch-lab-address">
                    {labLink.fundingAddress ?? FUNDING_ADDRESS_PENDING}
                  </code>
                  <div className="claimable-action-row">
                    {isTouchOnly === false ? (
                      <button
                        className="btn btn-primary"
                        disabled={fundingWithKasware || !labLink.fundingAddress}
                        onClick={() => void fundWithKasware()}
                        type="button"
                      >
                        {fundingWithKasware ? "Open KasWare..." : "Pay with KasWare"}
                      </button>
                    ) : (
                      <button
                        className="btn btn-primary"
                        disabled={!fundingWalletUri}
                        onClick={openFundingWallet}
                        type="button"
                      >
                        Open in wallet
                      </button>
                    )}
                    <button
                      className="btn"
                      disabled={!labLink.fundingAddress}
                      onClick={copyFundingAddress}
                      type="button"
                    >
                      Copy address
                    </button>
                    <button
                      className="btn"
                      disabled={!fundingWalletUri}
                      onClick={copyFundingUri}
                      type="button"
                    >
                      Copy wallet link
                    </button>
                  </div>
                  {labLink.fundingAddress ? (
                    <div className="claimable-funding-qr">
                      <FundingQrCode
                        ariaLabel={`Funding QR code for ${labLink.amountKas} KAS`}
                        paymentUri={fundingWalletUri}
                      />
                      <div className="claimable-funding-qr-copy">
                        <strong>Scan with Kaspium</strong>
                        <p>Exact address and amount included.</p>
                      </div>
                    </div>
                  ) : null}
                  <details className="batch-drop-more">
                    <summary>Wallet says &quot;storage mass exceeds maximum&quot;?</summary>
                    <p>
                      The wallet would leave a tiny change output. Send your balance to yourself
                      once to merge coins, then pay again. This is Kaspa&apos;s storage-mass rule,
                      not a Kaspa Links error.
                    </p>
                  </details>
                </div>
              ) : null}

              {singleStage === "expired_unfunded" ? (
                <div className="batch-drop-card">
                  <strong>This link was never paid</strong>
                  <p>Its claim window ended before a payment arrived. Nothing is locked.</p>
                  <button className="btn btn-primary" onClick={startAnotherLink} type="button">
                    Create a new link
                  </button>
                </div>
              ) : null}

              {singleStage === "share" ? (
                <SuccessHero
                  amount={{ kas: labLink.netClaimKas, label: "KAS ready to claim" }}
                  compact
                  title="Payment received!"
                >
                  {labLink.fundingMatch ? (
                    <a
                      href={kaspaStreamTransactionUrl(labLink.fundingMatch.transactionId)}
                      rel="noreferrer"
                      target="_blank"
                    >
                      View your payment
                    </a>
                  ) : null}
                </SuccessHero>
              ) : null}

              {singleStage === "share" ? (
                <div className="batch-drop-card">
                  <strong>Your link is ready</strong>
                  <p className="value-mono claimable-link-preview" title={claimUrl}>
                    {claimUrlPreview}
                  </p>
                  <div className="claimable-action-row">
                    {surface === "telegram" ? (
                      <button
                        className="btn btn-primary"
                        onClick={shareClaimLinkInTelegram}
                        type="button"
                      >
                        Send in Telegram
                      </button>
                    ) : null}
                    <button
                      className={surface === "telegram" ? "btn" : "btn btn-primary"}
                      onClick={copyClaimLink}
                      type="button"
                    >
                      {claimLinkCopied ? "Copied!" : "Copy claim link"}
                    </button>
                    {surface === "telegram" ? null : (
                      <button
                        className="btn"
                        onClick={() => void shareClaimLinkPrivately()}
                        type="button"
                      >
                        Send privately
                      </button>
                    )}
                    <button
                      className="btn"
                      onClick={() => window.open(claimUrl, "_blank", "noopener,noreferrer")}
                      type="button"
                    >
                      Open
                    </button>
                  </div>
                  <p>
                    Anyone who opens this link can claim the KAS, so send it in a private message.{" "}
                    {isAutoReturn
                      ? "If nobody claims it in time, the KAS returns to your wallet automatically."
                      : "Keep your private refund link below as well."}
                  </p>
                </div>
              ) : null}

              {singleStage === "share" && !isAutoReturn ? (
                <div className="batch-drop-card">
                  <strong>Private refund link</strong>
                  <p>
                    Keep it to yourself. After the claim window it sends unclaimed KAS back to you.
                  </p>
                  <button
                    className="btn"
                    disabled={!manageUrl}
                    onClick={copyManageLink}
                    type="button"
                  >
                    Copy refund link
                  </button>
                </div>
              ) : null}

              {singleStage === "returning" ? (
                <div className="batch-drop-card" aria-live="polite">
                  <strong>Returning {labLink.netClaimKas} KAS to your wallet</strong>
                  <p>
                    Nobody claimed the link in time. Kaspa Links sends the KAS back to{" "}
                    <span className="value-mono">
                      {labLink.returnAddress ? compactHex(labLink.returnAddress) : "your wallet"}
                    </span>{" "}
                    automatically, usually within a few minutes.
                  </p>
                  <ReturnNowControls
                    error={returnError}
                    onReturn={() => void returnNow()}
                    sending={returnSending}
                    transactionIds={returnTransactionIds}
                  />
                </div>
              ) : null}

              {singleStage === "refund" ? (
                <div className="batch-drop-card">
                  <strong>The claim window ended</strong>
                  <p>Refund the unclaimed KAS to your wallet with your private refund link.</p>
                  <div className="claimable-action-row">
                    {manageUrl ? (
                      <a className="btn btn-primary" href={manageUrl}>
                        Open refund page
                      </a>
                    ) : null}
                    <button
                      className="btn"
                      disabled={!manageUrl}
                      onClick={copyManageLink}
                      type="button"
                    >
                      Copy refund link
                    </button>
                  </div>
                </div>
              ) : null}

              {singleStage === "done" ? (
                labLink.status === "claimed" || labLink.status === "refunded" ? (
                  <SuccessHero
                    amount={{
                      kas: labLink.netClaimKas,
                      label:
                        labLink.status === "claimed"
                          ? "KAS went to the recipient"
                          : "KAS back in your wallet",
                    }}
                    title={
                      labLink.status === "claimed"
                        ? "Claimed!"
                        : isAutoReturn
                          ? "Returned to you"
                          : "Refunded to you"
                    }
                  >
                    <button className="btn btn-primary" onClick={startAnotherLink} type="button">
                      Create another link
                    </button>
                  </SuccessHero>
                ) : (
                  <div className="batch-drop-card batch-drop-done">
                    <strong>This link&apos;s KAS was spent on-chain</strong>
                    <button className="btn btn-primary" onClick={startAnotherLink} type="button">
                      Create another link
                    </button>
                  </div>
                )
              ) : null}

              <details className="batch-drop-more">
                <summary>More</summary>
                <div className="claimable-lab-mini-grid grid-two">
                  <div>
                    <span className="label">You sent</span>
                    <p>{labLink.amountKas} KAS</p>
                  </div>
                  <div>
                    <span className="label">Network fee</span>
                    <p>{labLink.feeKas} KAS</p>
                  </div>
                  <div>
                    <span className="label">Claim window</span>
                    <p>{labLink.validFor}</p>
                  </div>
                  <div>
                    <span className="label">Payment</span>
                    <p className="value-mono">
                      {labLink.fundingMatch ? (
                        <a
                          href={kaspaStreamTransactionUrl(labLink.fundingMatch.transactionId)}
                          rel="noreferrer"
                          target="_blank"
                        >
                          {compactHex(labLink.fundingMatch.transactionId)}
                        </a>
                      ) : (
                        "waiting…"
                      )}
                    </p>
                  </div>
                </div>
                <div className="batch-lab-actions">
                  {!isAutoReturn ? (
                    <button
                      className="btn"
                      onClick={() => void downloadRecoveryFile()}
                      type="button"
                    >
                      Download recovery file
                    </button>
                  ) : labLink.fundingMatch && singleStage !== "done" ? (
                    <button className="btn" onClick={() => void downloadReturnFile()} type="button">
                      Download return file
                    </button>
                  ) : null}
                  {singleStage !== "done" ? (
                    <button className="btn" onClick={startAnotherLink} type="button">
                      Start a different link
                    </button>
                  ) : null}
                </div>
                {isAutoReturn && labLink.fundingMatch && singleStage !== "done" ? (
                  <p className="muted batch-drop-field-hint">
                    Optional backup: the return file lets anyone send your KAS back to your wallet
                    after the claim window, even if Kaspa Links is unavailable.
                  </p>
                ) : null}
              </details>
            </section>
          )
        ) : null}

        {claimOnlyView ? (
          <section className="card claimable-lab-panel batch-drop-panel claim-receive-panel">
            {labLink ? (
              <>
                {claimBroadcast && labLink.status === "claimed" ? (
                  <SuccessHero
                    fiatKas={labLink.netClaimKas}
                    title={`You claimed ${labLink.netClaimKas} KAS!`}
                  >
                    <p>
                      {labLink.title} · sent to{" "}
                      <span className="value-mono">{compactHex(claimDestination)}</span>. It lands
                      in your wallet within seconds.
                    </p>
                    <a
                      href={kaspaStreamTransactionUrl(claimBroadcast.submittedTransactionId)}
                      rel="noreferrer"
                      target="_blank"
                    >
                      View transaction
                    </a>
                    <KasGamesHint />
                  </SuccessHero>
                ) : (
                  <header className="claim-receive-head">
                    <span className="label">
                      {claimAlreadyClosed ? "Claim link" : "Ready to claim"}
                    </span>
                    <strong className="claim-receive-amount">{labLink.netClaimKas} KAS</strong>
                    <KasFiatValue amountKas={labLink.netClaimKas} />
                    <h2 className="form-section-heading">{labLink.title}</h2>
                    {labLink.description &&
                    labLink.description !== DEFAULT_CLAIMABLE_DESCRIPTION ? (
                      <p className="muted">{labLink.description}</p>
                    ) : null}
                  </header>
                )}

                {claimAlreadyClosed ? (
                  claimBroadcast ? (
                    <GrowthPrompt accountFree={accountFree} source="claim-success" />
                  ) : (
                    <div className="batch-drop-card" role="status">
                      <strong>
                        {labLink.status === "refunded"
                          ? isAutoReturn
                            ? "This link went back to the sender"
                            : "The sender took this link back"
                          : labLink.status === "claimed"
                            ? "Someone already claimed this link"
                            : "This link's KAS was already spent"}
                      </strong>
                      <p>Each link can be claimed once. Ask the sender for a new one.</p>
                    </div>
                  )
                ) : claimWindowExpired || refundTiming.unlocked ? (
                  <div className="batch-drop-card" role="status">
                    <strong>This link has expired</strong>
                    <p>
                      {isAutoReturn
                        ? "Nobody claimed it in time, so the KAS goes back to the sender automatically."
                        : "Nobody claimed it in time. The sender can now take the KAS back."}
                    </p>
                    {isAutoReturn ? (
                      <ReturnNowControls
                        error={returnError}
                        onReturn={() => void returnNow()}
                        sending={returnSending}
                        transactionIds={returnTransactionIds}
                      />
                    ) : null}
                  </div>
                ) : (
                  <div className="batch-drop-card claim-receive-form">
                    <p className="claim-receive-window" role="timer" aria-live="polite">
                      {refundTiming.remainingLabel
                        ? `Claim within ${refundTiming.remainingLabel}`
                        : "Checking the claim window…"}
                    </p>
                    <label className="label" htmlFor="claimable-destination-address">
                      Your Kaspa address
                    </label>
                    <input
                      id="claimable-destination-address"
                      {...KASPA_ADDRESS_INPUT_PROPS}
                      onChange={(event) => setClaimDestination(event.target.value.trim())}
                      onFocus={warmBrowserSigner}
                      placeholder="kaspa:…"
                      value={claimDestination}
                    />
                    <div className="claimable-action-row">
                      <button
                        className="btn btn-primary"
                        disabled={
                          !shareReady ||
                          !labLink.fundingMatch ||
                          spendBuilding === "claim" ||
                          broadcasting === "claim"
                        }
                        onClick={() => void claimNow()}
                        onPointerEnter={warmBrowserSigner}
                        type="button"
                      >
                        {spendBuilding === "claim" || broadcasting === "claim"
                          ? "Claiming…"
                          : `Claim ${labLink.netClaimKas} KAS`}
                      </button>
                      {isTouchOnly === false ? (
                        <button
                          className="btn"
                          disabled={returnAddressLoading}
                          onClick={() => void fillAddressFromKasware(setClaimDestination)}
                          type="button"
                        >
                          {returnAddressLoading ? "Asking KasWare..." : "Use my KasWare address"}
                        </button>
                      ) : null}
                    </div>
                    {claimSendError || error ? (
                      <p className="error-text">{claimSendError || error}</p>
                    ) : null}
                    {!labLink.fundingMatch ? (
                      <p className="muted" aria-live="polite">
                        Waiting for the sender&apos;s payment. This page updates by itself.
                      </p>
                    ) : null}
                    <p className="muted">
                      Check the address: Kaspa payments cannot be reversed. Whoever claims first
                      receives the KAS.
                    </p>
                  </div>
                )}

                <details className="batch-drop-more">
                  <summary>How this works</summary>
                  <p className="muted">
                    The KAS is locked on the Kaspa network, not held by Kaspa Links. This browser
                    signs the payout with the private code in your link, and Kaspa Links only relays
                    the signed transaction. No account needed.
                  </p>
                </details>
              </>
            ) : (
              <div className="claimable-receiver-card claimable-code-recovery">
                <span className="label">Claim code required</span>
                <strong>{initialPublicLink?.title ?? "This claim link is incomplete"}</strong>
                {initialPublicLink ? (
                  <>
                    <p className="claimable-amount-line">{initialPublicLink.netClaimKas} KAS</p>
                    <KasFiatValue amountKas={initialPublicLink.netClaimKas} />
                  </>
                ) : null}
                <p>
                  X and some link shorteners remove the private part after <code>#</code>. Enter the
                  compact claim code shown in the post. It is checked and used only in this browser
                  and is never sent to Kaspa Links.
                </p>
                <form onSubmit={loadManualClaimCode}>
                  <label htmlFor="manual-claim-code">Claim code</label>
                  <input
                    autoComplete="off"
                    id="manual-claim-code"
                    onChange={(event) => setManualClaimCode(event.target.value.trim())}
                    placeholder="43-character claim code"
                    spellCheck={false}
                    value={manualClaimCode}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={!initialPublicLink || manualClaimCode.length === 0}
                    type="submit"
                  >
                    Continue to claim
                  </button>
                </form>
                <p className="muted">
                  The creator must share both the public link and its matching claim code. Never
                  enter a seed phrase or wallet private key here.
                </p>
              </div>
            )}
          </section>
        ) : null}

        {manageOnlyView ? (
          <section className="card claimable-lab-panel">
            <span className="label">{manageOnlyView ? "Your link" : "Receiver view"}</span>
            <h2>{manageOnlyView ? "Refund this Kaspa link" : "Claim this Kaspa link"}</h2>
            {labLink ? (
              <>
                <div className="claimable-receiver-card">
                  <span className="label">Claimable KAS</span>
                  <strong>{labLink.title}</strong>
                  <p className="claimable-amount-line">{labLink.netClaimKas} KAS</p>
                  <KasFiatValue amountKas={labLink.netClaimKas} />
                  <p className="claimable-link-description">{labLink.description}</p>
                  <p className="muted">
                    Receiver enters a valid mainnet Kaspa address and claims after explicit
                    confirmation. Wallet addresses are checked for format, not ownership.
                  </p>
                  {!claimAlreadyClosed && !claimWindowExpired ? (
                    <div className="claimable-countdown-card" role="timer" aria-live="polite">
                      <span className="label">Claim window</span>
                      <strong>
                        {refundTiming.remainingLabel
                          ? refundTiming.remainingLabel
                          : "Checking time..."}
                      </strong>
                      <p>
                        {refundTiming.remainingLabel
                          ? `Time left to claim this link through Kaspa Links. Refund DAA: ${labLink.refundLockTime}.`
                          : "Loading the current Kaspa DAA score to calculate the remaining claim time."}
                      </p>
                    </div>
                  ) : null}
                  {claimAlreadyClosed ? (
                    <>
                      <div className="claimable-closed-hero" role="status">
                        <div className="claimable-closed-mark" aria-hidden="true">
                          {claimBroadcast ? "Done" : "Closed"}
                        </div>
                        <div>
                          <span className="label">Claim status</span>
                          {claimBroadcast ? (
                            <>
                              <strong>You successfully claimed</strong>
                              <p>
                                The KAS is on its way to your address. This claim link is now closed
                                and cannot be used again.
                              </p>
                              <a
                                href={kaspaStreamTransactionUrl(
                                  claimBroadcast.submittedTransactionId,
                                )}
                                rel="noreferrer"
                                target="_blank"
                              >
                                View your claim transaction
                              </a>
                            </>
                          ) : (
                            <>
                              <strong>
                                {labLink.status === "refunded"
                                  ? "Refunded by the creator"
                                  : labLink.status === "claimed"
                                    ? "Already claimed"
                                    : "Already spent on-chain"}
                              </strong>
                              <p>
                                This claim link is closed and cannot be used again. Kaspa Links only
                                labels it claimed when the claim transaction was recorded.
                              </p>
                              {labLink.fundingMatch ? (
                                <a
                                  href={kaspaStreamTransactionUrl(
                                    labLink.fundingMatch.transactionId,
                                  )}
                                  rel="noreferrer"
                                  target="_blank"
                                >
                                  View funding transaction
                                </a>
                              ) : null}
                            </>
                          )}
                        </div>
                      </div>
                    </>
                  ) : claimWindowExpired ? (
                    <div className="claimable-expired-hero" role="status">
                      <div className="claimable-expired-mark" aria-hidden="true">
                        Expired
                      </div>
                      <div>
                        <span className="label">Claim status</span>
                        <strong>Claim window expired</strong>
                        <p>
                          {isAutoReturn
                            ? "This link expired before it was claimed. The KAS returns to the sender automatically."
                            : "This link reached its refund unlock time. The creator can now recover the unclaimed KAS if the output is still unspent."}
                        </p>
                        {isAutoReturn ? (
                          <ReturnNowControls
                            error={returnError}
                            onReturn={() => void returnNow()}
                            sending={returnSending}
                            transactionIds={returnTransactionIds}
                          />
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {!claimAlreadyClosed && !claimWindowExpired ? (
                    <div className="claimable-receiver-notes">
                      <div className="claimable-chain-event is-safety">
                        <span>How this avoids custody</span>
                        <p>
                          The locked KAS are on-chain, not held by Kaspa Links. This browser uses
                          the one-time claim code from the link to sign the payout to the address
                          you enter. The server receives only the signed transaction JSON when you
                          press the claim button.
                        </p>
                      </div>
                      <p className="muted">
                        How it works: step 1 prepares and signs the claim in this browser, step 2
                        broadcasts the signed transaction to Kaspa.
                      </p>
                    </div>
                  ) : null}
                </div>
                {!isAutoReturn && labLink.status === "refundable" ? (
                  <div className="claimable-refund-card">
                    <span className="label">Creator refund</span>
                    <strong>Refund available</strong>
                    <p className="muted">
                      The claim window has passed, so you can send the unclaimed KAS back to
                      yourself. The refund code is already held in this browser and is applied
                      automatically — you do <strong>not</strong> paste it here.
                    </p>
                    <span className="label">Your Kaspa address (where the refund is sent)</span>
                    <input
                      {...KASPA_ADDRESS_INPUT_PROPS}
                      onChange={(event) => setRefundDestination(event.target.value.trim())}
                      placeholder="kaspa:your-own-wallet-address"
                      value={refundDestination}
                    />
                    <button
                      className="btn"
                      disabled={!labLink.fundingMatch || spendBuilding === "refund"}
                      onFocus={warmBrowserSigner}
                      onClick={() => void buildLabSpend("refund")}
                      onPointerEnter={warmBrowserSigner}
                      type="button"
                    >
                      {spendBuilding === "refund" ? "Preparing..." : "Prepare refund transaction"}
                    </button>
                    {refundSendError && !refundSpend ? (
                      <p className="error-text">{refundSendError}</p>
                    ) : null}
                    {!refundSpend && !refundSendError && refundSendNotice ? (
                      <p className="success-text">{refundSendNotice}</p>
                    ) : null}
                    {refundSpend ? (
                      <div className="claimable-spend-result">
                        <span className="label">Ready to send refund</span>
                        <p className="value-mono">{compactHex(refundSpend.transactionId)}</p>
                        <p className="muted">
                          Output: {formatSompiForToccataLab(BigInt(refundSpend.outputAmountSompi))}{" "}
                          KAS . Nothing has been sent yet.
                        </p>
                        <div className="claimable-spend-actions">
                          <button
                            className="btn"
                            onClick={() => void copySpendJson(refundSpend)}
                            type="button"
                          >
                            Copy transaction JSON
                          </button>
                          <button
                            className="btn btn-primary"
                            disabled={broadcasting === "refund" || Boolean(refundBroadcast)}
                            onClick={() => void broadcastLabSpend(refundSpend)}
                            type="button"
                          >
                            {broadcasting === "refund" ? "Sending..." : "Send refund to Wallet"}
                          </button>
                        </div>
                        {refundSendError ? <p className="error-text">{refundSendError}</p> : null}
                        {!refundSendError && refundSendNotice ? (
                          <p className="success-text">{refundSendNotice}</p>
                        ) : null}
                        {refundBroadcast ? (
                          <p className="muted">
                            Broadcasted as{" "}
                            <a
                              href={kaspaStreamTransactionUrl(
                                refundBroadcast.submittedTransactionId,
                              )}
                              rel="noreferrer"
                              target="_blank"
                            >
                              {compactHex(refundBroadcast.submittedTransactionId)}
                            </a>
                            .
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : (
              <div className="claimable-receiver-card claimable-code-recovery">
                <span className="label">Private recovery</span>
                <strong>
                  {recoveryTarget?.title
                    ? `Recover ${recoveryTarget.title}`
                    : "Choose your recovery bundle"}
                </strong>
                <p>
                  Select the private JSON file downloaded before funding. This browser validates the
                  refund key and public contract locally, then checks the current on-chain status.
                </p>
                <button
                  className="btn btn-primary"
                  disabled={!enabled || !capabilities.ready}
                  onClick={() => recoveryInputRef.current?.click()}
                  type="button"
                >
                  Select recovery bundle
                </button>
                <p className="muted">
                  The file is read only by this browser. Kaspa Links never receives the private
                  refund key and cannot recreate a lost bundle.
                </p>
              </div>
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function ReturnNowControls({
  error,
  onReturn,
  sending,
  transactionIds,
}: {
  error: string;
  onReturn: () => void;
  sending: boolean;
  transactionIds: string[];
}) {
  if (transactionIds.length > 0) {
    return (
      <p className="success-text">
        Returned to the sender:{" "}
        {transactionIds.map((transactionId, index) => (
          <span key={transactionId}>
            {index > 0 ? ", " : null}
            <a href={kaspaStreamTransactionUrl(transactionId)} rel="noreferrer" target="_blank">
              {compactHex(transactionId)}
            </a>
          </span>
        ))}
      </p>
    );
  }
  return (
    <div className="claimable-return-now">
      <button className="btn" disabled={sending} onClick={onReturn} type="button">
        {sending ? "Returning..." : "Return now"}
      </button>
      {error ? <p className="error-text">{error}</p> : null}
    </div>
  );
}

async function readClaimableBroadcastResponse(
  response: Response,
): Promise<ClaimableBroadcastResponse> {
  const rawText = await response.text();
  if (!rawText) {
    return {
      error: {
        code: "EMPTY_RESPONSE",
        message: `Broadcast endpoint returned ${response.status} without a response body.`,
      },
    };
  }

  try {
    return JSON.parse(rawText) as ClaimableBroadcastResponse;
  } catch {
    if (response.status === 401) {
      return {
        error: {
          code: "AUTH_REQUIRED",
          message:
            "Broadcast was blocked. Reload the page, make sure you are signed in if needed, then build a fresh claim transaction and retry.",
        },
      };
    }

    if (response.status === 504) {
      return {
        error: {
          code: "UPSTREAM_TIMEOUT",
          message:
            "Kaspa broadcast timed out before we received a JSON response. Wait a few seconds, check the destination address, then build a fresh claim transaction and retry if nothing arrived.",
        },
      };
    }

    const preview = rawText.replace(/\s+/g, " ").trim().slice(0, 160);
    return {
      error: {
        code: "NON_JSON_RESPONSE",
        message: `Broadcast endpoint returned ${response.status} instead of JSON.${
          preview ? ` Response preview: ${preview}` : ""
        }`,
      },
    };
  }
}

function randomToken(prefix: string): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const encoded = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

  return prefix ? `${prefix}_${encoded}` : encoded;
}

function paintNextFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

function isUnmatchedRefundSpend(spend: ClaimableSpend, link: ClaimableLabLink | null): boolean {
  if (spend.mode !== "refund" || !link) return false;
  if (spend.fundingAmountSompi !== link.amountSompi) return true;
  if (!link.fundingMatch) return false;
  return (
    spend.fundingTransactionId !== link.fundingMatch.transactionId ||
    spend.fundingOutputIndex !== link.fundingMatch.outputIndex
  );
}

function isFundingOutputRecoverable(amountSompi: string, feeSompi: string): boolean {
  return BigInt(amountSompi) - BigInt(feeSompi) >= TOCCATA_CANARY_MIN_OUTPUT_SOMPI;
}

function compactHex(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}...${value.slice(-8)}`;
}

function isConsensusAlreadyAcceptedMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("already accepted by the consensus") ||
    normalized.includes("was already accepted")
  );
}

function projectDaaScore(
  currentDaaScore: string,
  loadedAtMs: null | number,
  nowMs: number,
): string {
  if (!currentDaaScore || loadedAtMs === null) return currentDaaScore;

  try {
    const elapsedSeconds = BigInt(Math.max(0, Math.floor((nowMs - loadedAtMs) / 1000)));
    return (
      BigInt(currentDaaScore) +
      elapsedSeconds * TOCCATA_CANARY_DAA_PER_SECOND_ESTIMATE
    ).toString();
  } catch {
    return currentDaaScore;
  }
}

function calculateRefundTiming(
  realDaaScore: string,
  projectedDaaScore: string,
  refundLockTime: string,
): { remainingLabel: string; unlocked: boolean } {
  if (!refundLockTime) {
    return { remainingLabel: "", unlocked: false };
  }

  try {
    const refundAfter = BigInt(refundLockTime);
    // The refund path is only truly spendable once the REAL on-chain DAA score
    // reaches refundLockTime (the contract lock_time). Gate "unlocked" on the
    // last fetched real score (refreshed every 30s) rather than the smooth
    // 10-DAA/s projection, so the refund action never appears before the tx
    // would actually be accepted by consensus.
    const unlocked = realDaaScore ? BigInt(realDaaScore) >= refundAfter : false;
    if (unlocked) {
      return { remainingLabel: "", unlocked: true };
    }

    const projected = projectedDaaScore ? BigInt(projectedDaaScore) : 0n;
    if (projected > 0n && projected < refundAfter) {
      return { remainingLabel: formatDaaDuration(refundAfter - projected), unlocked: false };
    }

    return { remainingLabel: "", unlocked: false };
  } catch {
    return { remainingLabel: "", unlocked: false };
  }
}

function formatDaaDuration(daaRemaining: bigint): string {
  const seconds =
    (daaRemaining + TOCCATA_CANARY_DAA_PER_SECOND_ESTIMATE - 1n) /
    TOCCATA_CANARY_DAA_PER_SECOND_ESTIMATE;
  if (seconds < 60n) {
    return `${seconds.toString()} sec`;
  }

  const minutes = seconds / 60n;
  const remainingSeconds = seconds % 60n;
  if (minutes < 60n) {
    return remainingSeconds > 0n
      ? `${minutes.toString()} min ${remainingSeconds.toString()} sec`
      : `${minutes.toString()} min`;
  }

  const hours = minutes / 60n;
  const remainingMinutes = minutes % 60n;
  if (hours < 48n) {
    return remainingMinutes > 0n
      ? `${hours.toString()} h ${remainingMinutes.toString()} min`
      : `${hours.toString()} h`;
  }

  const days = hours / 24n;
  const remainingHours = hours % 24n;
  return remainingHours > 0n
    ? `${days.toString()} days ${remainingHours.toString()} h`
    : `${days.toString()} days`;
}

function kaspaStreamTransactionUrl(txId: string): string {
  return `https://kaspa.stream/transactions/${encodeURIComponent(txId)}`;
}

function normalizeLabDescription(value: string): string {
  const trimmed = value.trim().slice(0, CLAIMABLE_DESCRIPTION_MAX_LENGTH);
  return trimmed || DEFAULT_CLAIMABLE_DESCRIPTION;
}

function normalizeLabTitle(value: string): string {
  const trimmed = value.trim().slice(0, CLAIMABLE_TITLE_MAX_LENGTH);
  return trimmed || DEFAULT_CLAIMABLE_TITLE;
}

function buildFundingWalletUri(link: ClaimableLabLink | null): string {
  if (!link?.fundingAddress) return "";
  return buildWalletLaunchUri({
    amountKas: link.amountKas,
    recipientAddress: link.fundingAddress,
  });
}

function buildLabClaimUrl(link: ClaimableLabLink | null): string {
  // Manage/refund links intentionally do not contain the claim key. Never try
  // to derive a public claim URL from that incomplete private state.
  if (
    !link?.claimCode ||
    !/^[0-9a-f]{64}$/i.test(link.claimCode) ||
    !link.fundingAddress ||
    !link.fundingMatch ||
    !link.redeemScriptHex
  ) {
    return "";
  }
  const origin = typeof window === "undefined" ? "https://kaspalinks.com" : window.location.origin;
  return buildCompactClaimUrl(
    `${origin}/claim?link=${encodeURIComponent(link.id)}`,
    link.claimCode,
  );
}

function buildLabManageUrl(link: ClaimableLabLink | null): string {
  if (!link?.fundingAddress || !link.fundingMatch || !link.redeemScriptHex || !link.refundCode) {
    return "";
  }

  const payload: ClaimableLabManagePayload = {
    amountKas: link.amountKas,
    amountSompi: link.amountSompi,
    createdAt: link.createdAt,
    createdAtMs: link.createdAtMs,
    description: link.description,
    feeKas: link.feeKas,
    feeSompi: link.feeSompi,
    fundingAddress: link.fundingAddress,
    fundingMatch: link.fundingMatch,
    id: link.id,
    netClaimKas: link.netClaimKas,
    redeemScriptHex: link.redeemScriptHex,
    refundCode: link.refundCode,
    refundLockTime: link.refundLockTime,
    refundPublicKey: link.refundPublicKey,
    title: link.title,
    validFor: link.validFor,
    version: 1,
  };
  const origin = typeof window === "undefined" ? "https://kaspalinks.com" : window.location.origin;
  return buildClaimableManageUrl(origin, payload);
}

function previewLabClaimUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const separator = parsed.hash.indexOf("=");
    const prefix = separator >= 0 ? parsed.hash.slice(0, separator + 1) : "#";
    const token = separator >= 0 ? parsed.hash.slice(separator + 1) : parsed.hash.slice(1);
    return `${parsed.origin}${parsed.pathname}${parsed.search}${prefix}${token.slice(0, 8)}...${token.slice(-6)}`;
  } catch {
    return compactHex(url);
  }
}

function parseLabClaimLinkFromHash(
  publicLink: PublicClaimableLinkMetadata | null,
): ClaimableLabLink | null {
  if (typeof window === "undefined") return null;

  const hash = window.location.hash.slice(1);
  if (hash.startsWith(CLAIMABLE_COMPACT_HASH_PREFIX) && publicLink) {
    try {
      const claimCode = decodeSharedClaimCode(hash.slice(CLAIMABLE_COMPACT_HASH_PREFIX.length));
      return hydratePublicClaimableLink(publicLink, claimCode);
    } catch {
      return null;
    }
  }

  if (!hash.startsWith(CLAIMABLE_LAB_HASH_PREFIX)) return null;

  try {
    const payload = decodeLabSharePayload(hash.slice(CLAIMABLE_LAB_HASH_PREFIX.length));
    if (!isClaimableLabSharePayload(payload)) return null;

    return {
      amountKas: payload.amountKas,
      amountSompi: payload.amountSompi,
      claimCode: payload.claimCode,
      claimPublicKey: payload.claimPublicKey,
      createdAt: payload.createdAt,
      createdAtMs: payload.createdAtMs,
      description: normalizeLabDescription(payload.description ?? ""),
      feeKas: payload.feeKas,
      feeSompi: payload.feeSompi,
      fundingAddress: payload.fundingAddress,
      fundingMatch: payload.fundingMatch,
      id: payload.id,
      netClaimKas: payload.netClaimKas,
      redeemScriptHex: payload.redeemScriptHex,
      refundCode: "",
      refundLockTime: payload.refundLockTime,
      refundPublicKey: "",
      scriptPublicKey: null,
      status: "shared",
      title: normalizeLabTitle(payload.title ?? ""),
      validFor: payload.validFor,
    };
  } catch {
    return null;
  }
}

function hydratePublicClaimableLink(
  publicLink: PublicClaimableLinkMetadata,
  claimCode: string,
): ClaimableLabLink {
  const claimKey = deriveToccataLabKeyPair(claimCode);
  if (claimKey.xOnlyPublicKey !== publicLink.claimPublicKey) {
    throw new Error("This claim key does not belong to this Kaspa link.");
  }

  return {
    ...publicLink,
    claimCode,
    refundCode: "",
    refundPublicKey: "",
    scriptPublicKey: null,
    status:
      publicLink.status === "claimed" ||
      publicLink.status === "refunded" ||
      publicLink.status === "spent_unknown"
        ? publicLink.status
        : publicLink.fundingMatch
          ? "shared"
          : "awaiting_funding",
  };
}

function parseLabManageLinkFromHash(): ClaimableLabLink | null {
  if (typeof window === "undefined") return null;

  const hash = window.location.hash.slice(1);
  if (!hash.startsWith(CLAIMABLE_MANAGE_HASH_PREFIX)) return null;

  try {
    const payload = decodeLabSharePayload(hash.slice(CLAIMABLE_MANAGE_HASH_PREFIX.length));
    if (!isClaimableLabManagePayload(payload)) return null;

    return {
      amountKas: payload.amountKas,
      amountSompi: payload.amountSompi,
      claimCode: "",
      claimPublicKey: "",
      createdAt: payload.createdAt,
      createdAtMs: payload.createdAtMs,
      description: normalizeLabDescription(payload.description ?? ""),
      feeKas: payload.feeKas,
      feeSompi: payload.feeSompi,
      fundingAddress: payload.fundingAddress,
      fundingMatch: payload.fundingMatch,
      id: payload.id,
      netClaimKas: payload.netClaimKas,
      redeemScriptHex: payload.redeemScriptHex,
      refundCode: payload.refundCode,
      refundLockTime: payload.refundLockTime,
      refundPublicKey: payload.refundPublicKey,
      scriptPublicKey: null,
      status: "shared",
      title: normalizeLabTitle(payload.title ?? ""),
      validFor: payload.validFor,
    };
  } catch {
    return null;
  }
}

function isClaimableLabManagePayload(value: unknown): value is ClaimableLabManagePayload {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;

  return (
    isNonEmptyString(value.amountKas) &&
    isNonEmptyString(value.amountSompi) &&
    isNonEmptyString(value.createdAt) &&
    typeof value.createdAtMs === "number" &&
    (value.description === undefined || typeof value.description === "string") &&
    isNonEmptyString(value.feeKas) &&
    isNonEmptyString(value.feeSompi) &&
    isNonEmptyString(value.fundingAddress) &&
    isFundingMatch(value.fundingMatch) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.netClaimKas) &&
    isNonEmptyString(value.redeemScriptHex) &&
    isNonEmptyString(value.refundCode) &&
    isNonEmptyString(value.refundLockTime) &&
    isNonEmptyString(value.refundPublicKey) &&
    (value.title === undefined || typeof value.title === "string") &&
    isNonEmptyString(value.validFor)
  );
}

function decodeLabSharePayload(value: string): unknown {
  return decodeClaimableFragmentPayload(value);
}

function isClaimableLabSharePayload(value: unknown): value is ClaimableLabSharePayload {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;

  return (
    isNonEmptyString(value.amountKas) &&
    isNonEmptyString(value.amountSompi) &&
    isNonEmptyString(value.claimCode) &&
    isNonEmptyString(value.claimPublicKey) &&
    isNonEmptyString(value.createdAt) &&
    typeof value.createdAtMs === "number" &&
    (value.description === undefined || typeof value.description === "string") &&
    isNonEmptyString(value.feeKas) &&
    isNonEmptyString(value.feeSompi) &&
    isNonEmptyString(value.fundingAddress) &&
    isFundingMatch(value.fundingMatch) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.netClaimKas) &&
    isNonEmptyString(value.redeemScriptHex) &&
    isNonEmptyString(value.refundLockTime) &&
    (value.title === undefined || typeof value.title === "string") &&
    isNonEmptyString(value.validFor)
  );
}

function isFundingMatch(value: unknown): value is NonNullable<ClaimableLabLink["fundingMatch"]> {
  return (
    isRecord(value) &&
    isNonEmptyString(value.amountSompi) &&
    (typeof value.blockTime === "number" || value.blockTime === null) &&
    typeof value.outputIndex === "number" &&
    Number.isInteger(value.outputIndex) &&
    value.outputIndex >= 0 &&
    isNonEmptyString(value.transactionId)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.download = filename;
  anchor.href = url;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

async function readTextFile(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Recovery file could not be read."));
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.readAsText(file);
  });
}

function safeFilename(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "claimable-link"
  );
}
