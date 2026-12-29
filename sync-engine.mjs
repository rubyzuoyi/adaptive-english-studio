export class RevisionSync {
  constructor({read,write,getDocument,onStatus=()=>{}}) {
    Object.assign(this,{read,write,getDocument,onStatus});
    this.version=0;this.dirty=false;this.conflict=false;this.inflight=null;
  }
  changed(){this.dirty=true;this.onStatus('pending');}
  async load(){
    if(this.inflight) await this.inflight;
    const row=await this.read();
    this.version=row?.version||0;this.dirty=false;this.conflict=false;
    this.onStatus('synced',this.version);
    return row?.document||null;
  }
  async flush(){
    if(this.conflict) throw new Error('revision_conflict');
    if(this.inflight) {await this.inflight;if(this.dirty) return this.flush();return;}
    if(!this.dirty)return;
    this.inflight=(async()=>{
      while(this.dirty){
        const serialized=JSON.stringify(this.getDocument());
        this.onStatus('saving');
        try{
          const saved=await this.write(this.version,JSON.parse(serialized));
          if(!Number.isSafeInteger(saved.version)||saved.version<=this.version)throw new Error('invalid_revision');
          this.version=saved.version;
          this.dirty=JSON.stringify(this.getDocument())!==serialized;
          this.onStatus(this.dirty?'pending':'synced',this.version);
        }catch(error){
          this.dirty=true;
          if(String(error.message).includes('revision_conflict')){this.conflict=true;this.onStatus('conflict');}
          else this.onStatus('error',error.message);
          throw error;
        }
      }
    })();
    try{await this.inflight;}finally{this.inflight=null;}
  }
}
