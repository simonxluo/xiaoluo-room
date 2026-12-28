// One request in flight per step. Approval notices bypass the trailing
// window, but never overtake an older request on a slower connection.
export function progressBuffer(send,ms=0,now=Date.now) {
  const controller=new AbortController();
  let latest,urgent,timer,busy=false,closed=false,next=0;
  async function flush(){
    if(closed || busy || timer || (urgent===undefined && latest===undefined))return;
    const priority=urgent!==undefined;
    const wait=next-now();
    if(!priority && wait>0){
      timer=setTimeout(()=>{timer=null;void flush();},wait);
      timer.unref();
      return;
    }
    busy=true;
    const value=priority?urgent:latest;
    if(priority)urgent=undefined;
    else latest=undefined;
    next=now()+ms;
    try{await send(value,controller.signal);}
    catch{
      if(!closed && urgent===undefined && (priority||latest===undefined)){
        if(priority)urgent=value;
        else latest=value;
        return; // next contact will retry
      }
    }finally{busy=false;}
    void flush();
  }
  return {
    push(value){if(!closed){latest=value;void flush();}},
    flush,
    urgent(value){
      if(closed)return;
      urgent=value;latest=undefined;clearTimeout(timer);timer=null;
      void flush();
    },
    close(){controller.abort();closed=true;clearTimeout(timer);latest=urgent=undefined;}
  };
}
