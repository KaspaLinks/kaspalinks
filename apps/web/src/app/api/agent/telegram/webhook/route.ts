import { createHash, timingSafeEqual } from "node:crypto";

import {
  groupAdminOnlyText,
  groupAnonymousAdminText,
  groupDecisionText,
  parseGroupDecisionCallback,
  type GroupPostDecision,
  groupSetupMessage,
  groupWelcomeText,
  isTelegramGroupAdminStatus,
  OpenAiIntentInterpreter,
  parseTelegramGroupCommand,
  privateGroupMissingText,
  privateGroupNotAdminText,
  privateGroupSetupMessage,
  TELEGRAM_ANONYMOUS_ADMIN_ID,
  TelegramApiClient,
  TelegramApiError,
  TelegramCommandError,
  estimateAiCostMicros,
  parseAiPrice,
  parseTelegramCommand,
  slugifyAgentTitle,
  telegramUpdateLabel,
  giveawayCardText,
  telegramGiveawayIdSchema,
  type InterpretedIntent,
  type TelegramCallbackQuery,
  type TelegramChatMemberUpdated,
  type TelegramMessage,
  type TelegramUpdate as TelegramUpdatePayload,
} from "@kaspa-actions/agent";
import {
  actorContext,
  ApplicationError,
  confirmIntentDraftTool,
  consumeTelegramConnectCodeTool,
  createClarificationDraftTool,
  createIntentDraftTool,
  createActionTool,
  disconnectTelegramTool,
  ensureTelegramGiveawayWorkspaceTool,
  ensureTelegramGroup,
  isTelegramBotMemberStatus,
  linkGiveawayToTelegramGroup,
  loadTelegramGroupLink,
  markTelegramGroupRemoved,
  markTelegramGroupWelcomed,
  migrateTelegramGroupChat,
  recordTelegramGroupMembership,
  getCreatorStatsTool,
  listActionsTool,
  listPaymentsTool,
  recordAiUsage,
  reserveAiQuota,
  updateAgentSettingsTool,
  setGiveawayResultSubscription,
  stopGiveawayResultSubscriptions,
} from "@kaspa-actions/application";
import { Prisma, prisma } from "@kaspa-actions/db";
import { formatSompiToKaspa } from "@kaspa-actions/kaspa";
import { parseGiveawayV6ConfigJson } from "@kaspa-actions/kaspa-indexer";
import { z } from "zod";

import { apiError, apiJson, apiMethodNotAllowed, ErrorCodes } from "@/lib/errors";

import { KASGAMES_URL } from "@/lib/kasgames";
import { enforceRateLimit, RateBuckets } from "@/lib/rate-limit-helpers";
import { getTelegramGiveawayCard } from "@/lib/telegram-giveaway";
import { giveawayV6AccessFor, isGiveawayV6CreationEnabled } from "@/lib/giveaway-v6-creation";
import { isGiveawayLabEnabled } from "@/lib/giveaway-lab";
import { isClaimableAnonymousEnabled } from "@/lib/claimable-flags";
import { touchTelegramActivity } from "@/lib/telegram-activity";
import { telegramBotUsername } from "@/lib/telegram-bot";
import { telegramActionPath } from "@/lib/telegram-links";
import { isToccataLabEnabled } from "@/lib/toccata-lab";

export const runtime = "nodejs";

const telegramChatSchema = z.object({
  id: z.union([z.number().int().safe(), z.string().regex(/^-?\d{1,20}$/)]),
  // Group titles are public; anything longer is cut, never rejected.
  title: z
    .string()
    .optional()
    .transform((value) => value?.slice(0, 128)),
  type: z.enum(["private", "group", "supergroup", "channel"]),
});

const telegramUpdateSchema = z
  .object({
    callback_query: z
      .object({
        id: z.string().min(1).max(128),
        from: z.object({
          id: z.union([z.number().int().positive().safe(), z.string().regex(/^\d{1,20}$/)]),
        }),
        data: z.string().max(64).optional(),
        message: z
          .object({
            message_id: z.number().int(),
            chat: z.object({
              id: z.union([z.number().int().safe(), z.string().regex(/^-?\d{1,20}$/)]),
              type: z.enum(["private", "group", "supergroup", "channel"]),
            }),
          })
          .optional(),
      })
      .optional(),
    message: z
      .object({
        message_id: z.number().int(),
        text: z.string().max(4096).optional(),
        from: z
          .object({
            id: z.union([z.number().int().positive().safe(), z.string().regex(/^\d{1,20}$/)]),
          })
          .optional(),
        chat: telegramChatSchema,
        migrate_to_chat_id: z
          .union([z.number().int().safe(), z.string().regex(/^-?\d{1,20}$/)])
          .optional(),
      })
      .optional(),
    my_chat_member: z
      .object({
        chat: telegramChatSchema,
        from: z.object({
          id: z.union([z.number().int().positive().safe(), z.string().regex(/^\d{1,20}$/)]),
        }),
        new_chat_member: z.object({ status: z.string().max(32) }),
        old_chat_member: z.object({ status: z.string().max(32) }),
      })
      .optional(),
    update_id: z.union([z.number().int().nonnegative().safe(), z.string().regex(/^\d{1,20}$/)]),
  })
  .passthrough();

function secureEquals(presented: string, expected: string): boolean {
  const left = createHash("sha256").update(presented).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not configured.`);
  return value;
}

function agentSettingsUrl() {
  return `${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}/agent`;
}

function usesCovenantStudio(creator: {
  prizeCovenantEnabled?: boolean;
  telegramBetaEnabled?: boolean;
}) {
  return (
    giveawayV6AccessFor({ prizeCovenantEnabled: creator.prizeCovenantEnabled === true }) !== null &&
    creator.telegramBetaEnabled === true
  );
}
function covenantStudioUrl(mode: "create" | "manage" = "create") {
  return `${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}/telegram?mode=${mode}`;
}
// Claim links need no account: the Mini App creates them like the account-free web
// page does, with the claim code generated in Telegram's browser.
function claimSetupUrl(input: { amountKas: string; title: string }) {
  const url = new URL(`${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}/telegram`);
  url.searchParams.set("mode", "claim");
  url.searchParams.set("amount", input.amountKas);
  if (input.title) url.searchParams.set("title", input.title);
  url.searchParams.set("utm_source", "telegram-bot");
  return url.toString();
}
// The Mini App start screen and its views; the bot's menu button opens the start screen.
function miniAppUrl(mode: "claim" | "mine" | "pay") {
  const url = new URL(`${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}/telegram`);
  url.searchParams.set("mode", mode);
  if (mode === "claim") url.searchParams.set("utm_source", "telegram-bot");
  return url.toString();
}
// /start for chats that can use the Mini App: four buttons instead of command syntax.
function startButtons(giveaway: boolean) {
  return [
    [
      { text: "Send KAS", web_app: { url: miniAppUrl("claim") } },
      { text: "Get paid", web_app: { url: miniAppUrl("pay") } },
    ],
    [
      ...(giveaway ? [{ text: "Giveaway", web_app: { url: covenantStudioUrl("create") } }] : []),
      { text: "My links", web_app: { url: miniAppUrl("mine") } },
    ],
  ];
}
function startText(giveaway: boolean) {
  return [
    "Kaspa Links",
    "",
    "Send KAS: a claim link for one person. If nobody claims it in time, the KAS comes back to you.",
    "Get paid: a payment link. Payments go straight to your wallet.",
    ...(giveaway
      ? ["Giveaway: fund a prize and share it. The winner is drawn automatically."]
      : []),
    "My links: everything you created here.",
    "",
    "No account needed. The Open button next to the message field brings you back here. /help lists all commands.",
  ].join("\n");
}
function covenantSetupUrl(input: { amountKas: string; title: string }) {
  const url = new URL(covenantStudioUrl("create"));
  url.searchParams.set("prize", input.amountKas);
  url.searchParams.set("title", input.title);
  return url.toString();
}
function helpButtons(covenant = false) {
  return [
    [
      { callback_data: "menu:links", text: "My links" },
      { callback_data: "menu:payments", text: "Payments" },
      { callback_data: "menu:stats", text: "Stats" },
    ],
    ...(covenant
      ? [
          [
            { callback_data: "menu:giveaways", text: "Giveaways" },
            {
              text: "Open giveaway app",
              web_app: { url: covenantStudioUrl() },
            },
          ],
        ]
      : []),
    [{ text: "Agent settings", url: agentSettingsUrl() }],
  ];
}

function giveawayAppButtons(covenant = false) {
  if (covenant)
    return [
      [{ text: "Create giveaway", web_app: { url: covenantStudioUrl("create") } }],
      [{ text: "Manage giveaways", web_app: { url: covenantStudioUrl("manage") } }],
    ];
  return [];
}

const helpText = [
  "KaspaLinks Agent command format",
  "",
  "Amounts are always entered in KAS. Both 10.5 and 10,5 work.",
  "Required values use <angle brackets>; optional values use [square brackets].",
  "",
  "Create a link",
  "/link <KAS> <title> — fixed transfer",
  "/invoice <KAS> <title> — fixed invoice",
  "/tip [KAS] <title> — optional fixed amount",
  "/donation [KAS] <title> — optional fixed amount",
  "/goal <KAS target> <title> — fundraising target",
  "/claim <KAS> [title] — send KAS with a claim link, no account needed",
  "/giveaway <KAS prize> <title> — open setup; choose the draw time in the Mini App",
  "",
  "SilverScript Mini App: set up → choose return wallet → fund → share.",
  "A KaspaLinks account is optional in Telegram. Prize: any amount from 0.2 KAS.",
  "Giveaways end at 00:00, 06:00, 12:00 or 18:00 UTC, up to 24h ahead; the winner is paid about 30 minutes later.",
  "Example: /giveaway 0.5 Weekend KAS",
  "Example: /link 5.5 Design payment",
  "",
  "View your account",
  "/links — recent links",
  "/payments — recent confirmed payments",
  "/stats — totals",
  "/giveaways — recent giveaways",
  "/disconnect — disconnect this chat",
  "",
  `For fun: KasGames, 30-second games where every click is a real Kaspa transaction (own wallet and 10 KAS needed): ${KASGAMES_URL}`,
].join("\n");

const telegramOnlyHelpText = [
  "Kaspa Links in Telegram",
  "",
  "No KaspaLinks account needed. Amounts are in KAS; 10.5 and 10,5 both work.",
  "",
  "Send KAS",
  "/claim <KAS> [title] — claim link for one person; unclaimed KAS comes back",
  "",
  "Get paid (set your wallet once with /wallet kaspa:…)",
  "/tip [KAS] <title> · /donation [KAS] <title>",
  "/goal <KAS target> <title> · /invoice <KAS> <title> · /link <KAS> <title>",
  "/links · /payments · /stats",
  "",
  "Giveaways",
  "/giveaway <KAS prize> <title> — open setup",
  "/giveaways — manage your giveaways",
  "/stop — turn off giveaway result reminders",
  "",
  "Giveaways end at 00:00, 06:00, 12:00 or 18:00 UTC, up to 24h ahead. Choose the return wallet before funding; no private key or recovery file is sent to KaspaLinks or Telegram.",
  "",
  `For fun: KasGames, 30-second games where every click is a real Kaspa transaction (own wallet and 10 KAS needed): ${KASGAMES_URL}`,
].join("\n");

function isTelegramOnlyCreator(creator: { accountKind?: string }) {
  return creator.accountKind === "TELEGRAM_ONLY";
}

// Commands that open (or reuse) an account-free Telegram workspace.
function opensTelegramWorkspace(command: ReturnType<typeof parseTelegramCommand>) {
  return (
    command?.kind === "start" ||
    command?.kind === "help" ||
    command?.kind === "prepare_giveaway" ||
    command?.kind === "giveaways" ||
    command?.kind === "create_action" ||
    command?.kind === "set_wallet" ||
    command?.kind === "show_wallet" ||
    command?.kind === "links" ||
    command?.kind === "payments" ||
    command?.kind === "stats"
  );
}

function isUniqueUpdateError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function connectedCreator(telegramUserId: string) {
  return prisma.telegramConnection.findUnique({
    include: { creator: true },
    where: { telegramUserId },
  });
}

async function renderLinks(creatorId: string): Promise<string> {
  const links = await listActionsTool(prisma, actorContext(creatorId, "telegram"), 10);
  if (links.length === 0) return "You do not have any links yet.";
  const appUrl = requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "");
  const creator = await prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
  return links
    .map((action) => {
      const path = telegramActionPath(creator, action);
      return `${action.disabledAt ? "Disabled" : "Active"}: ${action.title}\n${appUrl}${path}`;
    })
    .join("\n\n");
}

async function renderPayments(creatorId: string): Promise<string> {
  const payments = await listPaymentsTool(prisma, actorContext(creatorId, "telegram"), 10);
  if (payments.length === 0) return "No confirmed payments yet.";
  return payments
    .map((payment) => {
      const amount = payment.amountSompi ? `${formatSompiToKaspa(payment.amountSompi)} KAS` : "KAS";
      const tx = payment.txId
        ? `${payment.txId.slice(0, 10)}...${payment.txId.slice(-8)}`
        : "pending tx";
      return `${amount} - ${payment.action.title}\n${tx}`;
    })
    .join("\n\n");
}

async function renderStats(creatorId: string): Promise<string> {
  const stats = await getCreatorStatsTool(prisma, actorContext(creatorId, "telegram"));
  return [
    "KaspaLinks stats",
    `${stats.links} links`,
    `${stats.confirmedPayments} confirmed payments`,
    `${formatSompiToKaspa(stats.receivedSompi)} KAS received`,
  ].join("\n");
}

async function executeMenuAction(
  action: string,
  creatorId: string,
  covenant = false,
): Promise<string> {
  if (action === "giveaways" && covenant) {
    const rows = await prisma.giveaway.findMany({
      where: { creatorId, drawProtocolVersion: 6, v6Bootstrap: { isNot: null } },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        publicId: true,
        title: true,
        v6Bootstrap: { select: { config: true } },
        v6Projection: { select: { observedRegistrationCount: true, phase: true } },
      },
    });
    return rows.length
      ? rows
          .map((row) => {
            let participantCap = "?";
            try {
              const config = parseGiveawayV6ConfigJson(row.v6Bootstrap?.config);
              participantCap = String(config.shardCount * config.maxEntriesPerShard);
            } catch {
              // A malformed public projection remains visibly unverified.
            }
            return `${row.title} · ${row.v6Projection?.observedRegistrationCount ?? 0}/${participantCap} participants · ${row.v6Projection?.phase ?? "AWAITING_FUNDING"}\n${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}/giveaways/${row.publicId}`;
          })
          .join("\n\n")
      : "Create your first SilverScript giveaway below. Choose a return wallet, fund the prize and share your link.";
  }
  if (action === "giveaways") return "SilverScript giveaways are not enabled for this account yet.";
  if (action === "links") return renderLinks(creatorId);
  if (action === "payments") return renderPayments(creatorId);
  if (action === "stats") return renderStats(creatorId);
  return helpText;
}

// The admin answered "Post in <group>?" in the private chat. The question is
// replaced by the outcome, so its buttons cannot be pressed twice.
async function handleGroupDecision(
  client: TelegramApiClient,
  callback: TelegramCallbackQuery,
  input: { decision: GroupPostDecision; linkId: string; telegramUserId: string },
) {
  const chatId = String(callback.message?.chat.id ?? input.telegramUserId);
  const finish = async (text: string) => {
    await client.answerCallbackQuery(callback.id);
    if (callback.message) {
      try {
        await client.editMessageText({ chatId, messageId: callback.message.message_id, text });
        return;
      } catch {
        // An old question may no longer be editable; answer below it instead.
      }
    }
    await client.sendMessage({ chatId, text });
  };
  if (!isGiveawayV6CreationEnabled()) {
    await client.answerCallbackQuery(callback.id, "Giveaways are unavailable.");
    return;
  }
  const link = await loadTelegramGroupLink(prisma, input.linkId);
  if (!link || link.linkedByTelegramUserId !== input.telegramUserId) {
    await client.answerCallbackQuery(callback.id, "This question is no longer available.");
    return;
  }
  if (link.group.removedAt) {
    await finish(privateGroupMissingText);
    return;
  }
  if (input.decision === "post") {
    const status = await groupMemberStatus(client, link.group.chatId, input.telegramUserId);
    if (status !== "admin") {
      await finish(
        status === "missing" ? privateGroupMissingText : privateGroupNotAdminText(link.group.title),
      );
      return;
    }
  }
  let state: Awaited<ReturnType<typeof linkGiveawayToTelegramGroup>>["state"];
  try {
    ({ state } = await linkGiveawayToTelegramGroup(prisma, {
      chatId: link.group.chatId,
      creatorId: link.giveaway.creatorId,
      decision: input.decision,
      publicId: link.giveaway.publicId,
      telegramUserId: input.telegramUserId,
    }));
  } catch (error) {
    if (error instanceof ApplicationError && error.status < 500) {
      await finish(error.message);
      return;
    }
    throw error;
  }
  const outcome =
    state !== "confirmed"
      ? groupDecisionText("skip", link.group.title)
      : input.decision === "post"
        ? groupDecisionText("post", link.group.title)
        : `It's already posted in ${link.group.title?.trim() || "the group"}.`;
  await finish(`${link.giveaway.title}\n${outcome}`);
}

async function handleCallback(client: TelegramApiClient, callback: TelegramCallbackQuery) {
  const chat = callback.message?.chat;
  if (!chat || chat.type !== "private") {
    await client.answerCallbackQuery(callback.id, "Private chats only.");
    return;
  }
  const telegramUserId = String(callback.from.id);
  const groupDecision = parseGroupDecisionCallback(callback.data);
  if (groupDecision) {
    await handleGroupDecision(client, callback, { ...groupDecision, telegramUserId });
    return;
  }
  const watch = /^watch:(on|off):([a-zA-Z0-9_-]{1,48})$/.exec(callback.data ?? "");
  if (watch) {
    if (!isGiveawayLabEnabled()) {
      await client.answerCallbackQuery(callback.id, "Giveaways are unavailable.");
      return;
    }
    const result = await setGiveawayResultSubscription(prisma, {
      publicId: telegramGiveawayIdSchema.parse(watch[2]),
      telegramUserId,
      telegramChatId: String(chat.id),
      enabled: watch[1] === "on",
    });
    await client.answerCallbackQuery(
      callback.id,
      result.enabled ? "Result reminder enabled." : "Result reminder disabled.",
    );
    await client.sendMessage({
      chatId: String(chat.id),
      text: result.enabled
        ? `Result reminder enabled for ${result.title}. Use /stop to stop all giveaway reminders.`
        : `Result reminder disabled for ${result.title}.`,
      buttons: [
        [
          {
            text: result.enabled ? "Turn off reminder" : "Notify me of the result",
            callback_data: `watch:${result.enabled ? "off" : "on"}:${watch[2]}`,
          },
        ],
      ],
    });
    return;
  }
  const connection = await connectedCreator(telegramUserId);
  if (!connection || connection.telegramChatId !== String(chat.id)) {
    await client.answerCallbackQuery(callback.id, "Connect this private chat first.");
    return;
  }
  const actor = actorContext(connection.creatorId, "telegram");
  const data = callback.data ?? "";

  if (data === "notify:on" || data === "notify:off") {
    await updateAgentSettingsTool(prisma, actor, { notificationsEnabled: data === "notify:on" });
    await client.answerCallbackQuery(
      callback.id,
      data === "notify:on" ? "Alerts enabled." : "Alerts disabled.",
    );
    return;
  }
  if (data.startsWith("menu:")) {
    const action = data.slice(5);
    await client.sendMessage({
      ...(action === "giveaways"
        ? { buttons: giveawayAppButtons(usesCovenantStudio(connection.creator)) }
        : {}),
      chatId: String(chat.id),
      text: await executeMenuAction(
        action,
        connection.creatorId,
        usesCovenantStudio(connection.creator),
      ),
    });
    await client.answerCallbackQuery(callback.id);
    return;
  }
  if (data.startsWith("draft:")) {
    const result = await confirmIntentDraftTool(
      prisma,
      actor,
      telegramUserId,
      data.slice("draft:".length),
    );
    await client.sendMessage({
      chatId: String(chat.id),
      text: result.alreadyConfirmed
        ? "This draft was already confirmed."
        : "Confirmed and created successfully.",
    });
    await client.answerCallbackQuery(callback.id, "Confirmed.");
    return;
  }
  await client.answerCallbackQuery(callback.id, "Unknown action.");
}

async function createFromCommand(
  connection: Awaited<ReturnType<typeof connectedCreator>> & {},
  command: Extract<ReturnType<typeof parseTelegramCommand>, { kind: "create_action" }>,
  updateId: string,
) {
  if (!connection.creator.defaultRecipientAddress) {
    throw new ApplicationError(
      "DEFAULT_ADDRESS_REQUIRED",
      isTelegramOnlyCreator(connection.creator)
        ? "Set the wallet that receives payments first: /wallet kaspa:…"
        : `Set a default recipient address first with /wallet kaspa:… or in ${agentSettingsUrl()}`,
      409,
    );
  }
  const telegramOnly = isTelegramOnlyCreator(connection.creator);
  const action = await createActionTool(
    prisma,
    actorContext(connection.creatorId, "telegram"),
    {
      ...(command.type === "kaspa.goal"
        ? { goalKas: command.amountKas }
        : command.amountKas
          ? { amountKas: command.amountKas }
          : {}),
      ...(telegramOnly ? { hiddenFromProfile: true } : {}),
      recipientAddress: connection.creator.defaultRecipientAddress,
      slug: slugifyAgentTitle(command.title),
      title: command.title,
      type: command.type,
    },
    {
      ...(telegramOnly ? { accountFree: { source: "telegram-bot" } } : {}),
      idempotencyKey: `telegram-update:${updateId}`,
    },
  );
  const path = telegramActionPath(connection.creator, action);
  return `Created: ${action.title}\n${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}${path}`;
}

async function resolveRuleActionId(
  creatorId: string,
  reference: string | null,
): Promise<string | undefined> {
  if (!reference) return undefined;
  const action = await prisma.action.findFirst({
    select: { id: true },
    where: {
      creatorId,
      deletedAt: null,
      OR: [
        { id: reference },
        { publicId: reference },
        { slug: reference.toLowerCase() },
        { title: { equals: reference, mode: "insensitive" } },
      ],
    },
  });
  if (!action) throw new ApplicationError("ACTION_NOT_FOUND", "I could not find that link.", 404);
  return action.id;
}

async function handleAiText(
  client: TelegramApiClient,
  connection: NonNullable<Awaited<ReturnType<typeof connectedCreator>>>,
  text: string,
) {
  if (
    process.env.AGENT_AI_ENABLED !== "true" ||
    !connection.creator.agentAiEnabled ||
    !connection.creator.agentAiConsentAt
  ) {
    await client.sendMessage({
      chatId: connection.telegramChatId,
      text: helpText,
      buttons: helpButtons(),
    });
    return;
  }
  if (text.length > 750)
    throw new ApplicationError("AI_INPUT_TOO_LONG", "Use 750 characters or less.");

  const actor = actorContext(connection.creatorId, "telegram");
  const model = process.env.OPENAI_AGENT_MODEL?.trim() || "gpt-5.6-luna";
  const inputPrice = parseAiPrice(
    process.env.OPENAI_AGENT_INPUT_USD_PER_MILLION,
    0.2,
    "OPENAI_AGENT_INPUT_USD_PER_MILLION",
  );
  const outputPrice = parseAiPrice(
    process.env.OPENAI_AGENT_OUTPUT_USD_PER_MILLION,
    1.2,
    "OPENAI_AGENT_OUTPUT_USD_PER_MILLION",
  );
  const reservedCost = estimateAiCostMicros(
    { inputTokens: 512, outputTokens: 300 },
    { inputUsdPerMillion: inputPrice, outputUsdPerMillion: outputPrice },
  );
  const reservation = await reserveAiQuota(
    prisma,
    actor,
    connection.creator.timezone,
    reservedCost,
  );
  const interpreter = new OpenAiIntentInterpreter({
    apiKey: requiredEnv("OPENAI_API_KEY"),
    model,
  });

  let result: Awaited<ReturnType<OpenAiIntentInterpreter["interpret"]>>;
  try {
    result = await interpreter.interpret(text);
  } catch (error) {
    await recordAiUsage(prisma, actor, reservation, {
      actualCostMicros: reservedCost,
      errorCode: "INTERPRETER_FAILED",
      model,
      status: "failed",
    });
    throw error;
  }

  const cost = estimateAiCostMicros(result, {
    inputUsdPerMillion: inputPrice,
    outputUsdPerMillion: outputPrice,
  });
  await recordAiUsage(prisma, actor, reservation, {
    actualCostMicros: cost,
    inputTokens: result.inputTokens,
    intent: result.intent.intent,
    model,
    outputTokens: result.outputTokens,
    status: "completed",
  });
  await respondToAiIntent(client, connection, result.intent, reservation.warning);
}

async function respondToAiIntent(
  client: TelegramApiClient,
  connection: NonNullable<Awaited<ReturnType<typeof connectedCreator>>>,
  intent: InterpretedIntent,
  warning: boolean,
) {
  const actor = actorContext(connection.creatorId, "telegram");
  if (intent.intent === "list_links") {
    await client.sendMessage({
      chatId: connection.telegramChatId,
      text: await renderLinks(connection.creatorId),
    });
    return;
  }
  if (intent.intent === "list_payments") {
    await client.sendMessage({
      chatId: connection.telegramChatId,
      text: await renderPayments(connection.creatorId),
    });
    return;
  }
  if (intent.intent === "read_stats") {
    await client.sendMessage({
      chatId: connection.telegramChatId,
      text: await renderStats(connection.creatorId),
    });
    return;
  }
  if (intent.intent === "needs_clarification") {
    await createClarificationDraftTool(prisma, actor, connection.telegramUserId, {
      actionReference: intent.actionReference,
      actionType: intent.actionType,
      amountKas: intent.amountKas,
      goalKas: intent.goalKas,
      title: intent.title,
    });
    await client.sendMessage({
      chatId: connection.telegramChatId,
      text: intent.clarificationQuestion ?? "Please clarify the missing details.",
    });
    return;
  }
  if (intent.intent === "create_action") {
    if (!connection.creator.defaultRecipientAddress) {
      throw new ApplicationError(
        "DEFAULT_ADDRESS_REQUIRED",
        `Set a default recipient address first: ${agentSettingsUrl()}`,
      );
    }
    if (!intent.actionType || !intent.title) {
      throw new ApplicationError("AI_INTENT_INVALID", "The action type or title is missing.");
    }
    const draft = await createIntentDraftTool(prisma, actor, connection.telegramUserId, {
      intent: "create_action",
      payload: {
        ...(intent.actionType === "kaspa.goal"
          ? { goalKas: intent.goalKas ?? undefined }
          : { amountKas: intent.amountKas ?? undefined }),
        recipientAddress: connection.creator.defaultRecipientAddress,
        slug: slugifyAgentTitle(intent.title),
        title: intent.title,
        type: intent.actionType,
      },
    });
    await client.sendMessage({
      buttons: [[{ callback_data: `draft:${draft.id}`, text: "Confirm" }]],
      chatId: connection.telegramChatId,
      text: `Draft: create ${intent.actionType} "${intent.title}"${warning ? "\nAI budget is above 80%." : ""}`,
    });
    return;
  }
  if (intent.intent === "create_notification_rule") {
    if (!intent.ruleKind)
      throw new ApplicationError("AI_INTENT_INVALID", "The rule type is missing.");
    const actionId = await resolveRuleActionId(connection.creatorId, intent.actionReference);
    const draft = await createIntentDraftTool(prisma, actor, connection.telegramUserId, {
      intent: "create_notification_rule",
      payload: {
        ...(actionId ? { actionId } : {}),
        completeOnInvoicePayment: intent.completeOnInvoicePayment ?? false,
        kind: intent.ruleKind,
        ...(intent.minimumKas ? { minimumKas: intent.minimumKas } : {}),
      },
    });
    await client.sendMessage({
      buttons: [[{ callback_data: `draft:${draft.id}`, text: "Confirm rule" }]],
      chatId: connection.telegramChatId,
      text: `Draft notification rule: ${intent.ruleKind}`,
    });
    return;
  }
  await client.sendMessage({
    chatId: connection.telegramChatId,
    text: "I could not map that request. Try /help.",
  });
}

function isGroupChat(chat: { type: string }) {
  return chat.type === "group" || chat.type === "supergroup";
}

// The bot joined or left a group. A join gets one short welcome.
async function handleMembership(client: TelegramApiClient, update: TelegramChatMemberUpdated) {
  if (!isGroupChat(update.chat)) return;
  const chatId = String(update.chat.id);
  const result = await recordTelegramGroupMembership(prisma, {
    active: isTelegramBotMemberStatus(update.new_chat_member.status),
    chatId,
    title: update.chat.title ?? null,
  });
  if (result.welcome) await client.sendMessage({ chatId, text: groupWelcomeText() });
}

// In groups the bot answers only /giveaway and /help, so it never talks over a chat.
async function handleGroupMessage(client: TelegramApiClient, message: TelegramMessage) {
  const chatId = String(message.chat.id);
  if (message.migrate_to_chat_id !== undefined) {
    await migrateTelegramGroupChat(prisma, chatId, String(message.migrate_to_chat_id));
    return;
  }
  const botUsername = telegramBotUsername();
  const text = message.text?.trim();
  if (!botUsername || !text || !message.from) return;
  const command = parseTelegramGroupCommand(text, botUsername);
  if (!command) return;
  const group = await ensureTelegramGroup(prisma, { chatId, title: message.chat.title ?? null });
  const reply = { chatId, replyToMessageId: message.message_id };
  if (command.kind === "help") {
    // Adding the bot through a link also sends /start; the welcome already went out.
    if (group.recentlyWelcomed) return;
    await client.sendMessage({ ...reply, text: groupWelcomeText() });
    await markTelegramGroupWelcomed(prisma, chatId);
    return;
  }
  if (!isGiveawayV6CreationEnabled()) {
    await client.sendMessage({
      ...reply,
      text: "Giveaways are temporarily unavailable. Please try again later.",
    });
    return;
  }
  const userId = String(message.from.id);
  if (userId === TELEGRAM_ANONYMOUS_ADMIN_ID) {
    await client.sendMessage({ ...reply, text: groupAnonymousAdminText });
    return;
  }
  const member = await client.getChatMember(chatId, userId);
  if (!isTelegramGroupAdminStatus(member.status)) {
    await client.sendMessage({ ...reply, text: groupAdminOnlyText });
    return;
  }
  await client.sendMessage({
    ...reply,
    ...groupSetupMessage({ botUsername, chatId, title: group.title }),
  });
}

/**
 * The admin's status in a group, checked live with Telegram. "missing" when the
 * bot is no longer in that group.
 */
async function groupMemberStatus(
  client: TelegramApiClient,
  groupChatId: string,
  telegramUserId: string,
): Promise<"admin" | "missing" | "not_admin"> {
  try {
    const member = await client.getChatMember(groupChatId, telegramUserId);
    return isTelegramGroupAdminStatus(member.status) ? "admin" : "not_admin";
  } catch (error) {
    if (!(error instanceof TelegramApiError) || !error.permanent) throw error;
    if (error.connectionUnavailable || /chat not found/i.test(error.message)) {
      await markTelegramGroupRemoved(prisma, groupChatId);
      return "missing";
    }
    return "not_admin";
  }
}

// The private chat's answer to the group's "Set up giveaway" link.
async function handleGroupSetup(
  client: TelegramApiClient,
  input: { chatId: string; groupChatId: string; telegramUserId: string },
) {
  if (!isGiveawayV6CreationEnabled()) {
    await client.sendMessage({
      chatId: input.chatId,
      text: "SilverScript giveaways are temporarily unavailable. Please try again later.",
    });
    return;
  }
  const group = await prisma.telegramGroup.findUnique({
    select: { chatId: true, removedAt: true, title: true },
    where: { chatId: input.groupChatId },
  });
  const status =
    group && !group.removedAt
      ? await groupMemberStatus(client, group.chatId, input.telegramUserId)
      : "missing";
  if (!group || status === "missing") {
    await client.sendMessage({ chatId: input.chatId, text: privateGroupMissingText });
    return;
  }
  if (status === "not_admin") {
    await client.sendMessage({ chatId: input.chatId, text: privateGroupNotAdminText(group.title) });
    return;
  }
  let connection = await connectedCreator(input.telegramUserId);
  if (!connection) {
    const workspace = await ensureTelegramGiveawayWorkspaceTool(prisma, {
      telegramChatId: input.chatId,
      telegramUserId: input.telegramUserId,
    });
    connection = { ...workspace.connection, creator: workspace.creator };
  }
  if (!usesCovenantStudio(connection.creator)) {
    await client.sendMessage({
      chatId: input.chatId,
      text: "SilverScript giveaways are not enabled for this account yet.",
    });
    return;
  }
  await client.sendMessage({
    chatId: input.chatId,
    ...privateGroupSetupMessage({
      appUrl: requiredEnv("NEXT_PUBLIC_APP_URL"),
      chatId: group.chatId,
      title: group.title,
    }),
  });
}

async function handleMessage(
  client: TelegramApiClient,
  message: TelegramMessage,
  updateId: string,
) {
  if (isGroupChat(message.chat)) {
    await handleGroupMessage(client, message);
    return;
  }
  if (message.chat.type !== "private" || !message.from) return;
  const chatId = String(message.chat.id);
  const telegramUserId = String(message.from.id);
  const text = message.text?.trim();
  if (!text) return;

  const command = parseTelegramCommand(text);
  if (command?.kind === "stop_giveaway_alerts") {
    await stopGiveawayResultSubscriptions(prisma, telegramUserId);
    await client.sendMessage({ chatId, text: "All giveaway result reminders are off." });
    return;
  }
  if (command?.kind === "public_giveaway" || command?.kind === "watch_giveaway") {
    const card = await getTelegramGiveawayCard(command.publicId);
    if (!card) throw new ApplicationError("GIVEAWAY_NOT_FOUND", "Giveaway is unavailable.", 404);
    await client.sendMessage({
      chatId,
      text: giveawayCardText(card),
      buttons: [
        [
          {
            text: "Open giveaway",
            web_app: {
              url: `${requiredEnv("NEXT_PUBLIC_APP_URL").replace(/\/$/, "")}/toccata-lab/giveaway/${card.publicId}`,
            },
          },
        ],
        [{ text: "Notify me of the result", callback_data: `watch:on:${card.publicId}` }],
      ],
    });
    return;
  }
  if (command?.kind === "group_setup") {
    await handleGroupSetup(client, { chatId, groupChatId: command.chatId, telegramUserId });
    return;
  }
  if (command?.kind === "prepare_claim") {
    if (!isToccataLabEnabled() || !isClaimableAnonymousEnabled()) {
      await client.sendMessage({
        chatId,
        text: "Claim links are temporarily unavailable. Please try again later.",
      });
      return;
    }
    // A workspace lets the link show up in My links and the bot report its claim or return.
    if (!(await connectedCreator(telegramUserId))) {
      await ensureTelegramGiveawayWorkspaceTool(prisma, { telegramChatId: chatId, telegramUserId });
    }
    await client.sendMessage({
      buttons: [[{ text: "Create claim link", web_app: { url: claimSetupUrl(command) } }]],
      chatId,
      text:
        `Claim link for ${command.amountKas} KAS${command.title ? ` · ${command.title}` : ""}\n\n` +
        "You pay it once from your wallet, then send the link to one person. " +
        "If nobody claims it in time, the KAS returns to your wallet automatically. No account needed.",
    });
    return;
  }
  if (command?.kind === "connect") {
    const existing = await connectedCreator(telegramUserId);
    if (existing?.telegramChatId === chatId && !existing.blockedAt) {
      await client.sendMessage({
        chatId,
        text: isTelegramOnlyCreator(existing.creator)
          ? "This chat already has account-free SilverScript giveaway access. Connecting that workspace to a Creator account is not available yet."
          : `Already connected to KaspaLinks creator ${existing.creator.username}. Try /help to continue.`,
      });
      return;
    }
    const connected = await consumeTelegramConnectCodeTool(prisma, {
      code: command.code,
      telegramChatId: chatId,
      telegramUserId,
    });
    await client.sendMessage({
      buttons: [
        [
          { callback_data: "notify:on", text: "Enable payment alerts" },
          { callback_data: "notify:off", text: "Not now" },
        ],
      ],
      chatId,
      text: `Connected to KaspaLinks creator ${connected.creator.username}. Payment alerts are off until you enable them.`,
    });
    return;
  }

  let connection = await connectedCreator(telegramUserId);
  if (!connection && opensTelegramWorkspace(command)) {
    const giveawayCommand = command?.kind === "prepare_giveaway" || command?.kind === "giveaways";
    if (giveawayCommand && !isGiveawayV6CreationEnabled()) {
      await client.sendMessage({
        chatId,
        text: "SilverScript giveaways are temporarily unavailable. Please try again later.",
      });
      return;
    }
    const workspace = await ensureTelegramGiveawayWorkspaceTool(prisma, {
      telegramChatId: chatId,
      telegramUserId,
    });
    connection = { ...workspace.connection, creator: workspace.creator };
  }
  if (!connection || connection.telegramChatId !== chatId) {
    await client.sendMessage({
      buttons: [[{ text: "Open Agent settings", url: agentSettingsUrl() }]],
      chatId,
      text:
        "Use /giveaway or /claim without a KaspaLinks account. " +
        "Payment-link, payment and stats commands still require a connected Creator account. " +
        "Open KaspaLinks Agent settings and send /connect followed by its connection code to use those features.",
    });
    return;
  }

  if (!command) {
    await handleAiText(client, connection, text);
    return;
  }
  if (command.kind === "start" && connection.creator.telegramBetaEnabled) {
    const giveaway = usesCovenantStudio(connection.creator);
    await client.sendMessage({
      buttons: startButtons(giveaway),
      chatId,
      text: startText(giveaway),
    });
    return;
  }
  if (command.kind === "start" || command.kind === "help") {
    await client.sendMessage({
      buttons: isTelegramOnlyCreator(connection.creator)
        ? giveawayAppButtons(usesCovenantStudio(connection.creator))
        : helpButtons(usesCovenantStudio(connection.creator)),
      chatId,
      text: isTelegramOnlyCreator(connection.creator) ? telegramOnlyHelpText : helpText,
    });
    return;
  }
  if (command.kind === "disconnect") {
    if (isTelegramOnlyCreator(connection.creator)) {
      await client.sendMessage({
        chatId,
        text: "This Telegram chat is the access to your account-free giveaways, so it cannot be disconnected. New giveaways use a return wallet committed in SilverScript and need no recovery file.",
      });
      return;
    }
    await disconnectTelegramTool(prisma, actorContext(connection.creatorId, "telegram"));
    await client.sendMessage({ chatId, text: "Telegram disconnected from KaspaLinks." });
    return;
  }
  if (
    command.kind === "giveaways" ||
    command.kind === "links" ||
    command.kind === "payments" ||
    command.kind === "stats"
  ) {
    await client.sendMessage({
      ...(command.kind === "giveaways"
        ? { buttons: giveawayAppButtons(usesCovenantStudio(connection.creator)) }
        : {}),
      chatId,
      text: await executeMenuAction(
        command.kind,
        connection.creatorId,
        usesCovenantStudio(connection.creator),
      ),
    });
    return;
  }
  if (command.kind === "prepare_giveaway" && usesCovenantStudio(connection.creator)) {
    await client.sendMessage({
      chatId,
      buttons: [[{ text: "Review giveaway", web_app: { url: covenantSetupUrl(command) } }]],
      text: `Review “${command.title}” in the SilverScript studio. The ${command.amountKas} KAS prize is prefilled; pick the draw time there. Nothing has been created or funded yet.`,
    });
    return;
  }
  if (command.kind === "prepare_giveaway") {
    await client.sendMessage({
      chatId,
      text: "SilverScript giveaways are not enabled for this account yet. The previous giveaway creator has been retired.",
    });
    return;
  }
  if (command.kind === "show_wallet") {
    const address = connection.creator.defaultRecipientAddress;
    await client.sendMessage({
      chatId,
      text: address
        ? `Payments go to ${address}\nChange it with /wallet kaspa:…`
        : "No wallet set yet. Send /wallet followed by your Kaspa address.",
    });
    return;
  }
  if (command.kind === "set_wallet") {
    await updateAgentSettingsTool(prisma, actorContext(connection.creatorId, "telegram"), {
      defaultRecipientAddress: command.address,
    });
    await client.sendMessage({
      chatId,
      text: `Wallet saved. New payment links pay to ${command.address}`,
    });
    return;
  }
  if (command.kind === "create_action") {
    const text = await createFromCommand(connection, command, updateId);
    await client.sendMessage({
      // Payment alerts are off until the creator turns them on.
      ...(connection.notificationsEnabled
        ? {}
        : {
            buttons: [
              [
                { callback_data: "notify:on", text: "Enable payment alerts" },
                { callback_data: "notify:off", text: "Not now" },
              ],
            ],
          }),
      chatId,
      text,
    });
    return;
  }
  await client.sendMessage({ chatId, text: "Unknown command. Try /help." });
}

// Group commands are counted apart from the same commands in private chats.
function updateLabel(update: TelegramUpdatePayload): null | string {
  if (update.my_chat_member) return "group:member";
  const label = telegramUpdateLabel({
    callbackData: update.callback_query?.data,
    text: update.message?.text,
  });
  if (update.message && isGroupChat(update.message.chat))
    return label?.startsWith("/") ? `group:${label}` : null;
  return label;
}

export async function POST(request: Request) {
  let webhookSecret: string;
  let client: TelegramApiClient;
  try {
    webhookSecret = requiredEnv("TELEGRAM_WEBHOOK_SECRET");
    client = new TelegramApiClient(requiredEnv("TELEGRAM_BOT_TOKEN"));
  } catch {
    return apiError(ErrorCodes.SERVER_ERROR, "Telegram integration is unavailable.", 503);
  }
  const presented = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!presented || !secureEquals(presented, webhookSecret)) {
    return apiError(ErrorCodes.NOT_FOUND, "Not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return apiError(ErrorCodes.INVALID_BODY, "Request body must be JSON.", 400);
  }
  const parsed = telegramUpdateSchema.safeParse(raw);
  if (!parsed.success) return apiError(ErrorCodes.INVALID_BODY, "Invalid Telegram update.", 400);
  const update = parsed.data as TelegramUpdatePayload;
  const updateId = String(update.update_id);

  const processingAt = new Date();
  try {
    await prisma.telegramUpdate.create({
      data: {
        attempts: 1,
        label: updateLabel(update),
        processingAt,
        updateId,
      },
    });
  } catch (error) {
    if (!isUniqueUpdateError(error)) throw error;
    const claimed = await prisma.telegramUpdate.updateMany({
      data: { attempts: { increment: 1 }, errorCode: null, processingAt },
      where: {
        processedAt: null,
        updateId,
        OR: [
          { processingAt: null },
          { processingAt: { lt: new Date(processingAt.getTime() - 2 * 60_000) } },
        ],
      },
    });
    if (claimed.count !== 1) return apiJson({ ok: true });
  }

  try {
    const userId = update.callback_query?.from.id ?? update.message?.from?.id;
    if (userId !== undefined) {
      const limited = enforceRateLimit(RateBuckets.AGENT_MUTATION, `telegram:${userId}`);
      if (!limited.allowed)
        throw new ApplicationError("RATE_LIMITED", "Too many commands. Please wait a minute.", 429);
      await touchTelegramActivity(prisma, { telegramUserId: String(userId) }, processingAt);
    }
    if (update.callback_query) await handleCallback(client, update.callback_query);
    else if (update.my_chat_member) await handleMembership(client, update.my_chat_member);
    else if (update.message) await handleMessage(client, update.message, updateId);
    await prisma.telegramUpdate.update({
      data: { errorCode: null, processedAt: new Date(), processingAt: null },
      where: { updateId },
    });
  } catch (error) {
    const isPermanentInputError =
      error instanceof TelegramCommandError ||
      (error instanceof ApplicationError && error.status < 500);
    const code =
      error instanceof TelegramCommandError
        ? "COMMAND_INVALID"
        : error instanceof ApplicationError
          ? error.code
          : "PROCESSING_FAILED";
    await prisma.telegramUpdate.update({
      data: { errorCode: code, processingAt: null },
      where: { updateId },
    });
    const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id;
    if (chatId !== undefined) {
      try {
        await client.sendMessage({
          chatId: String(chatId),
          text:
            error instanceof TelegramCommandError || error instanceof ApplicationError
              ? error.message
              : "The request could not be completed. Try again shortly.",
        });
      } catch {
        // Telegram retries the update because this webhook returns 503 below.
      }
    }
    if (isPermanentInputError) {
      await prisma.telegramUpdate.update({
        data: { processedAt: new Date(), processingAt: null },
        where: { updateId },
      });
      return apiJson({ ok: true });
    }
    return apiError(ErrorCodes.SERVER_ERROR, "Telegram update could not be processed.", 503);
  }

  return apiJson({ ok: true });
}

const methodNotAllowed = () => apiMethodNotAllowed(["POST"]);
export { methodNotAllowed as DELETE, methodNotAllowed as GET, methodNotAllowed as PATCH };
