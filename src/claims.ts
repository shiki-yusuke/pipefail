import type { CheckKind } from "./shell/analyze.js";

/** Any of these makes a sentence something other than a plain statement of success. */
const REJECT = [
  // negation, failure, contrast
  /\b(?:not|cannot|never|no longer|fail(?:s|ed|ing|ures?)?|broken|still|except|but|however|although|though|without)\b/i,
  /n['’]t\b/i,
  // conditions, plans, wishes
  /\b(?:if|once|when|whether|until|unless|after|before|should|will|would|could|can|may|might|must)\b/i,
  /['’]ll\b/i,
  /\b(?:needs? to|have to|has to|want|make sure|makes sure|ensures?|ensuring|verify|expect(?:s|ed)?|assum(?:e|es|ing)|hopefully|so that|goal|trying)\b/i,
  // partial or past results
  /\b(?:some|most|many|few|only|half|almost|nearly|partially|previously|earlier|used to)\b/i,
  // announcing or explaining a check instead of reporting it
  /\b(?:let me|let['’]?s|i will|going to|to see|running|confirm(?:ing)?|(?:check|verify)(?:ing)? (?:that|the|all))\b/i,
  /[:：]\s*$/,
  // quotes, requirements, other places
  /\b(?:says?|said|claims?|claimed|readme|criteri(?:a|on)|on (?:the )?main)\b/i,
  // Japanese
  /か(?:を|、)?確認|確認し(?:ます|てい)|確かめ|こと(?:を|が|は|も|[。、\s]*$)|main\s*(?:ブランチ)?\s*では/i,
  /ない|ません|なかった|失敗|落ち|未|たら|れば|なら|時点|まで|はず|予定|ように|ください|場合|かどうか|べき|ましょう|一部|だけ|のみ|以外|後に|次第|以前|ものの|けど|が、/,
  /[?？]/,
];

const TOOL_ARGS = String.raw`(?:\s+(?:-\S+|run|check|\.))*`;
const NOUNS: Record<CheckKind, string> = {
  test: String.raw`(?:(?:unit |integration |e2e )?tests|(?:unit |full |entire )?test suites?|(?:npm|pnpm|yarn|bun|go|cargo) (?:run )?test|(?:vitest|jest|pytest)${TOOL_ARGS})`,
  typecheck: String.raw`(?:type[- ]?check(?:s|ing)?|(?:tsc|mypy|pyright|vue-tsc)${TOOL_ARGS})`,
  lint: String.raw`(?:lint(?:ing|er)?|(?:eslint|biome|ruff)${TOOL_ARGS})`,
  build: "build",
};
const ANY_NOUN = `(?:${Object.values(NOUNS).join("|")})`;
const VERB = String.raw`(?:(?:now|all|both|is|are|was|were|has|have|successfully|fully|completely|been)\s+)*(?:pass(?:es|ed|ing)?|green|clean|succeed(?:s|ed)?|successful)\b`;
/** Before the noun: nothing, punctuation, or a word that does not narrow the claim ("new tests pass" does). */
const LEAD = String.raw`(?:^|[,;:()—–✅✓✔-]\s*|\b(?:and|so|now|that|with|confirmed|confirms|since|because|as)\s+)`;
const DETERMINER = String.raw`(?:(?:now|all|the|our|your|full|whole|entire|existing|both|of)\s+)*`;
const COUNT = String.raw`(?:(?:all(?:\s+of)?(?:\s+the)?\s+\d[\d,]*|\d+\s*/\s*\d+)\s+)?`;

const JA_NOUNS: Record<CheckKind, string> = {
  test: "(?:(?:ユニット|単体|結合|全|全ての|すべての)?テスト(?:スイート)?|tests?)",
  typecheck: "(?:型検査|型チェック|タイプチェック|type-?check|tsc|mypy|pyright)",
  lint: "(?:lint|リント|eslint|biome|ruff)",
  build: "(?:ビルド|build)",
};
const JA_ANY = `(?:${Object.values(JA_NOUNS).join("|")})`;
const JA_SUCCESS =
  "(?:通りました|通っています|通っている|通過(?!し(?:た|ない))|成功(?!さ|する|すれ|し(?:た(?!。|$)|て(?!い)|な)|後|率|時|条件|基準|の)|パスしました|パスしています|合格しました|グリーンです|緑です)";

interface Patterns {
  english: RegExp;
  japanese: RegExp;
  noErrors?: RegExp;
}

function patterns(kind: CheckKind): Patterns {
  const list = String.raw`(?:\s*(?:,\s*and|,|/|&|\+|and)\s+(?:the\s+)?${ANY_NOUN})*`;
  const before = String.raw`(?:${ANY_NOUN}\s*(?:,\s*and|,|/|&|\+|and)\s+(?:the\s+)?)*`;
  const jaList = String.raw`(?:\s*(?:と|・|、|,|/)\s*${JA_ANY})*`;
  const errors = { typecheck: "type(?:script)?", lint: "(?:es)?lint(?:ing|er)?" }[kind as "typecheck" | "lint"];
  return {
    english: new RegExp(`${LEAD}${DETERMINER}${COUNT}${before}${NOUNS[kind]}${list}\\s+${VERB}`, "i"),
    japanese: new RegExp(
      `(?<!新しい|新規|追加した|この|その|他の|該当)${JA_NOUNS[kind]}${jaList}\\s*(?:は|が|も)?\\s*` +
        `(?:(?:全て|すべて|全部|全件|無事に?|問題なく|\\d[\\d,]*\\s*件(?:が|とも|すべて|全て)?|\\d+\\s*/\\s*\\d+\\s*(?:件)?(?:で|が)?)\\s*)*${JA_SUCCESS}`,
      "i",
    ),
    ...(errors ? { noErrors: new RegExp(`\\b(?:no|zero|0)\\s+${errors}\\s+errors\\b`, "i") } : {}),
  };
}

const PATTERNS: Record<CheckKind, Patterns> = {
  test: patterns("test"),
  typecheck: patterns("typecheck"),
  lint: patterns("lint"),
  build: patterns("build"),
};

/** Sentences keep their final punctuation. A dot inside a word (`a.test.ts`) does not end one. */
function sentences(text: string): string[] {
  return text.match(/(?:[^.!?。！？\n]|\.(?![\s"')\]]|$))+[.!?。！？]*/gm) ?? [];
}

/** A plain claim is short. The limit also bounds the matching time on generated text. */
const MAX_SENTENCE = 400;

function isPartial(sentence: string): boolean {
  return [...sentence.matchAll(/(\d[\d,]*)\s*(?:\/|of|out of)\s*(\d[\d,]*)/g)].some((m) => m[1] !== m[2]);
}

/** True when a sentence states, as a fact about now, that this kind of check passed. */
export function isPassClaim(text: string, kind: CheckKind): boolean {
  const { english, japanese, noErrors } = PATTERNS[kind];
  return sentences(text.replace(/[*_`]/g, "")).some((raw) => {
    const sentence = raw.trim().replace(/^(?:[-•>#]+|\d+[.)])\s*/, "");
    if (sentence.length > MAX_SENTENCE || isPartial(sentence) || REJECT.some((re) => re.test(sentence))) return false;
    return english.test(sentence) || japanese.test(sentence) || (noErrors?.test(sentence) ?? false);
  });
}
