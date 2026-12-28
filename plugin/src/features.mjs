// Shared by the wire adapters, the host and the offline console bundle.
// These are capabilities, never grants. A modern receiver has to report
// its validated policy for this claim before tiered handling is enabled.
import profile from './protocol.config.json' with {type:'json'};
export const protocol = profile.protocol;
export const approvalVersion=profile.approvalVersion;
export const reconcileMessage='xl'+protocol+':reconcile';
export function receiverFeatures(worker) {
  const mode=worker?.mode;
  const version=worker?.protocol===protocol && typeof worker.version==='string' &&
    /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(worker.version);
  const known=!!version && Number(version[1])===profile.receiverMajor &&
    (Number(version[2])>profile.receiverMinor ||
     Number(version[2])===profile.receiverMinor && Number(version[3])>=profile.receiverPatch) &&
    ['host','local','headless'].includes(mode);
  const pool=known && mode==='host';
  const approvals=known && mode!=='headless';
  return {known,settings:known,approvals,meeting:approvals,pool,reports:known,relay:pool,
    tiered:pool && worker.approvalCapabilities?.policy==='tiered'};
}
