/* Piper browser inference adapter. Runtime WASM assets are served by the upstream Piper demo. */
"use strict";
const PIPER_ASSET_BASE = "https://piper-tts.github.io/vendor";
const PH_CFG = { pad:"_", bos:"^", eos:"$", interspersePad:true, addBos:true, addEos:true };
ort.env.wasm.wasmPaths = PIPER_ASSET_BASE + "/ort/";
ort.env.wasm.numThreads = 1;
let phonemizerPromise;
function getPhonemizer(){
 return phonemizerPromise ??= (async()=>{
  let out=[];
  const mod=await createPiperPhonemize({
   print:line=>out.push(JSON.parse(line)),
   printErr:line=>console.warn("[Piper phonemizer]",line),
   locateFile:file=>PIPER_ASSET_BASE+"/phonemize/"+file
  });
  return {phonemize(texts,lang){
   out=[];
   const rc=mod.callMain(["--espeak_data","/espeak-ng-data","--language",lang,"--input",JSON.stringify(texts.map(text=>({text})))]);
   if(rc!==0)throw new Error("Text phonemization failed (code "+rc+").");
   return out;
  }};
 })();
}
async function createEngine(onnxUrl,cfgUrl){
 const [modelResponse,cfgResponse]=await Promise.all([fetch(onnxUrl),fetch(cfgUrl)]);
 if(!modelResponse.ok||!cfgResponse.ok)throw new Error("Selected voice model could not be downloaded.");
 const [buf,cfg]=await Promise.all([modelResponse.arrayBuffer(),cfgResponse.json()]);
 const session=await ort.InferenceSession.create(buf,{executionProviders:["wasm"]});
 const inf=cfg.inference??{},sampleRate=cfg.audio?.sample_rate??22050,lang=cfg.espeak?.voice??"en-us";
 return {
  cfg,sampleRate,
  async infer(ids,speakerId,opts={}){
   const feeds={
    input:new ort.Tensor("int64",BigInt64Array.from(ids.map(BigInt)),[1,ids.length]),
    input_lengths:new ort.Tensor("int64",BigInt64Array.from([BigInt(ids.length)]),[1]),
    scales:new ort.Tensor("float32",Float32Array.from([opts.noiseScale??inf.noise_scale??0.667,opts.lengthScale??inf.length_scale??1,opts.noiseW??inf.noise_w??0.8]),[3])
   };
   if(speakerId!=null)feeds.sid=new ort.Tensor("int64",BigInt64Array.from([BigInt(speakerId)]),[1]);
   const {output}=await session.run(feeds);return output.data;
  },
  async speak(text,opts={}){
   const phonemizer=await getPhonemizer();
   const [{phoneme_ids}]=phonemizer.phonemize([text],lang);
   const eos=cfg.phoneme_id_map[PH_CFG.eos][0],sentences=[];let current=[];
   for(const id of phoneme_ids){current.push(id);if(id===eos){sentences.push(current);current=[];}}
   if(current.length)sentences.push(current);
   const gap=new Float32Array(Math.round(sampleRate*(opts.sentenceSilence??0.2))),chunks=[];
   for(const ids of sentences){chunks.push(await this.infer(ids,opts.speakerId,opts),gap);}
   const pcm=new Float32Array(chunks.reduce((sum,chunk)=>sum+chunk.length,0));
   let offset=0;for(const chunk of chunks){pcm.set(chunk,offset);offset+=chunk.length;}
   return pcm;
  },
  dispose(){session.release();}
 };
}
function toWav(samples,sampleRate){
 const buffer=new ArrayBuffer(44+samples.length*2),view=new DataView(buffer);
 const write=(offset,value)=>[...value].forEach((char,index)=>view.setUint8(offset+index,char.charCodeAt(0)));
 write(0,"RIFF");view.setUint32(4,36+samples.length*2,true);write(8,"WAVE");write(12,"fmt ");
 view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
 view.setUint32(24,sampleRate,true);view.setUint32(28,sampleRate*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);
 write(36,"data");view.setUint32(40,samples.length*2,true);
 for(let i=0;i<samples.length;i++)view.setInt16(44+i*2,Math.max(-1,Math.min(1,samples[i]))*32767,true);
 return new Blob([buffer],{type:"audio/wav"});
}
window.Piper={createEngine,getPhonemizer,toWav};
