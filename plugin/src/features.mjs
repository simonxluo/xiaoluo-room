// Shared by the wire adapters, the host and the offline console bundle.
// These are capabilities, never grants. A modern receiver has to report
// its validated policy for this claim before tiered handling is enabled.
import profile from './protocol.config.json' with {type:'json'};
export const protocol = profile.protocol;
export const legacyProtocol=profile.legacyProtocol;
export const approvalVersion=profile.approvalVersion;
export const reconcileMessage='xl'+protocol+':reconcile';
const threshold=profile.minor;
export function receiverFeatures(worker) {
  const mode=worker?.mode;
  const match=worker?.protocol===protocol && typeof worker.version==='string' &&
    /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(worker.version);
  const modern=!!match && ['host','local','headless'].includes(mode);
  const minor=modern && Number(match[1])===profile.receiverMajor ? Number(match[2]) : -1;
  const approvals=minor>=threshold.approvals && mode!=='headless';
  const pool=mode==='host' && minor>=threshold.pool;
  const reports=minor>=threshold.reports;
  return {
    known:modern || worker?.protocol===legacyProtocol,
    settings:minor>=threshold.settings,approvals,meeting:approvals && minor>=threshold.meeting,pool,reports,
    relay:pool && minor>=threshold.relay,
    legacyApprovalLimit:approvals && minor<threshold.tiered,
    tiered:pool && minor>=threshold.tiered && (!reports || worker.approvalCapabilities?.policy==='tiered'),
    fixedMinutes:approvals && minor===threshold.approvals ? (Number(match[3])===0?5:15) : null
  };
}
