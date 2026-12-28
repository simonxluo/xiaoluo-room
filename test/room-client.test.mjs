import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as next} from 'node:timers/promises';

test('room tab isolates an aborted status read and never resubmits a draft',async()=>{
  let Room,plugin;
  const doc=new EventTarget(),effects=[],calls=[],slots=[];
  let cursor=0;
  const react={
    memo:component=>component,
    createElement:(type,props,...children)=>typeof type==='function'?type(props):{type,props,children},
    useState(v){const i=cursor++;if(!(i in slots))slots[i]=v;return [slots[i],x=>slots[i]=typeof x==='function'?x(slots[i]):x]},
    useEffect(fn){effects.push(fn)},useLayoutEffect(){},useRef(v){return slots[cursor++]??={current:v}}
  };
  runInNewContext(readFileSync(new URL('../plugin/client.js',import.meta.url),'utf8'),{
    window:{__ModuleLoader__:{load(value){plugin=value.factory(()=>react)}}},
    TextEncoder,AbortController,clearTimeout,setTimeout,document:doc
  });
  plugin.apply({
    effect:fn=>fn(),locale:{register(){},bind:()=>x=>x},sidebarRightTabs:{register(){}},
    slots:{inject:(_,fn)=>fn(),register:(_,component)=>{if(component.name==='Room')Room=component}},
    connection:{rpc:{call:(_,path,{args},signal)=>new Promise(resolve=>calls.push({path,args,signal,resolve}))}}
  });
  const tab={visible:true,signal:new AbortController().signal};
  function render(){cursor=0;return Room({useTabInfo:()=>({tab})})}
  function find(el,type){if(el?.type===type)return el;return el?.children?.flat().map(v=>find(v,type)).find(Boolean)}
  render();
  const cleanup=effects.splice(0).map(fn=>fn());
  try {
    assert.equal(calls.length,1);
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(calls[0].signal.aborted,true);
    const snapshot={state:'online',protocol:'room/1',role:'server',generation:'first',cursor:1,revision:'new',
      messages:[{id:1,t:Date.now(),who:'server',nonce:'message-1',text:'From this panel'}]};
    calls[1].resolve({ok:true,value:snapshot});
    calls[0].resolve({ok:true,value:{...snapshot,state:'offline',revision:'old'}});
    await next();
    assert.equal(find(render(),'article').props['data-self'],true);
    find(render(),'textarea').props.onChange({target:{value:'draft'}});
    const key=find(render(),'textarea').props.onKeyDown;
    for(let i=0;i<2;i++)key({key:'Enter',ctrlKey:true,nativeEvent:{},preventDefault(){}});
    assert.equal(calls.length,3);
    assert.equal(calls[2].args.text,'draft');
    find(render(),'textarea').props.onChange({target:{value:'edited'}});
    calls[2].resolve({ok:true,value:{ok:true}});
    await next();
    assert.equal(find(render(),'textarea').props.value,'edited');
  } finally {for(const fn of cleanup)fn()}
});
