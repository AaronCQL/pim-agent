const SUBAGENT_RESULT = "subagent_result";
const BASH_RESULT = "bash_result";
const SUBAGENT_NOTICE = "subagent_notice";
const BASH_NOTICE = "bash_notice";

type ResultKind = {
  readonly customType: string;
  readonly kind: string;
  readonly spawnTool: string;
  readonly stopTool?: string;
};

const results = [
  {
    customType: SUBAGENT_RESULT,
    kind: "subagent",
    spawnTool: "subagent",
    stopTool: "subagent",
  },
  {
    customType: BASH_RESULT,
    kind: "bash",
    spawnTool: "bash",
  },
] as const satisfies readonly ResultKind[];

export type JobKind = (typeof results)[number]["kind"];
export type JobResultType = (typeof results)[number]["customType"];
export type JobUpdateType = typeof SUBAGENT_NOTICE | typeof BASH_NOTICE;
export type JobMessageType = JobResultType | JobUpdateType;

function isUpdate(customType: string): customType is JobUpdateType {
  return customType === SUBAGENT_NOTICE || customType === BASH_NOTICE;
}

export const JobMessageKinds = {
  results: results as readonly ResultKind[],
  SUBAGENT_RESULT,
  BASH_RESULT,
  SUBAGENT_NOTICE,
  BASH_NOTICE,
  isUpdate,
} as const;
