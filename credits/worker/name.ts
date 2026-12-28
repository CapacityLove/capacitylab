/** The model's Worker: `capacitylab-credits` in prod, `capacitylab-credits-<stage>` on a stand. */
export const creditsWorkerName = (stage: string) =>
  stage === "prod" ? "capacitylab-credits" : `capacitylab-credits-${stage}`
