export class DispatchHeld extends Error {
  constructor(target, id) {
    super(`${target==='mac'?'Mac':'服务器'} 任务 ${id.slice(0,8)} 的执行结果待核对。本次请求未排队，请核对后再提交。`);
    this.blocker=id;
    this.code = 'EXECUTION_UNRESOLVED';
  }
}
