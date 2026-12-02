/** An inherited session model can change between measurements. Each new model
 * starts a recorded stage; its parent and candidate must still be freshly
 * measured together. Historical attempts and acceptance receipts stay intact. */
function historyFor(experiment) {
  if(experiment.modelStages)return structuredClone(experiment.modelStages)
  const history=[]
  for(const attempt of [experiment.baseline,...(experiment.attempts??[])].filter(Boolean)) {
    const snapshot=attempt.modelSnapshot
    if(snapshot?.fingerprint&&history.at(-1)?.fingerprint!==snapshot.fingerprint)history.push(nextStage(history,snapshot))
  }
  return history
}
function nextStage(history,snapshot) {
  const previous=history.at(-1)?.fingerprint??null
  let index=history.at(-1)?.index??0
  const changed=previous!==null&&previous!==snapshot.fingerprint
  if(previous!==snapshot.fingerprint)index++
  return {index:index||1,fingerprint:snapshot.fingerprint,provider:snapshot.config.provider??null,model:snapshot.config.model??null,
    changed,previousFingerprint:changed?previous:null,scope:'fresh-parent-candidate-within-stage',
    notice:changed?'Model changed: parent and candidate are remeasured under the new model. Scores from different stages are not a same-model improvement.':'Improvement evidence belongs only to the paired measurement in this model stage.'}
}
export const measurementStage=(experiment,snapshot)=>nextStage(historyFor(experiment),snapshot)
export function recordMeasurementStage(experiment,snapshot) {
  const history=historyFor(experiment),stage=nextStage(history,snapshot)
  if(history.at(-1)?.fingerprint!==snapshot.fingerprint)history.push(stage)
  experiment.modelStages=history
  return stage
}
