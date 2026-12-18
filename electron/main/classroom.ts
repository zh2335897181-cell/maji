import { ClassroomTasks } from './classroomTasks';
import { projectContext } from './projectAttachments';
import { app, dialog, BrowserWindow } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { getDb } from './db/connection';
import { assertWritable, holdBackgroundWrites } from './backup/writeGate';
import { summaryWindows, validateClassroom, type ClassroomRecord, type ClassroomStatus } from '../../src/lib/classroom';
import type { ClassroomProjectContext } from '../../src/lib/projectAttachments';
import type { AIService } from './ai/service';
import {speechRuntime,speechModel,speechConfig,speechPython,speechReady,isSpeechMaintenance} from './ai/speechRuntime';
import {createCourse,listCourses} from './db/courses';
import {createNote,getNote,updateNote} from './db/notes';
import {doc,heading,paragraph,type DocNode} from '../../src/lib/noteDoc';
import {markdownToDoc} from '../../src/lib/markdownDoc';
import {ClassroomFloatingWindow} from './classroomFloating';
import {loadSettings} from './db/library';
import type {ClassroomEdit,ClassroomFloatingSnapshot} from '../../src/lib/classroom';

export class ClassroomService {
  private quickAnswer?:string;
  private questionTask:Promise<void>|null=null;

  private answerQuestion(record:ClassroomRecord) {
    if(this.questionTask||this.state!=='recording')return;
    const last=record.chunks.at(-1)?.text??'';
    if(!/[？?]|[吗呢]|什么|为什么|怎么|如何|哪[个些里]|多少|能不能|是不是|谁来|还是/.test(last))return;
    const recent=record.chunks.slice(-31,-1).map(chunk=>chunk.text).join(' / ').slice(-5500);
    const opening=record.chunks.slice(0,Math.min(8,record.chunks.length-1))
      .map(chunk=>chunk.text).join(' / ').slice(0,1400);
    const context=JSON.stringify({opening,recent,latest:last.slice(-1000)});
    this.questionTask=this.ai.answerClassroomQuestion(context).then(answer=>{
      if(this.current===record&&answer&&answer!=='NONE')this.quickAnswer=answer;
    }).catch(()=>{
      if(this.current===record)this.quickAnswer='课堂问答暂不可用，请检查 AI 服务配置。';
    }).finally(()=>{this.questionTask=null;});
  }

  private tasks = new ClassroomTasks();
  private child:ChildProcessWithoutNullStreams|null=null;
  private current:ClassroomRecord|null=null;
  private queue:Promise<void>=Promise.resolve();
  private state:ClassroomStatus['state']='idle';
  private runningState:'recording'|'importing'='recording';
  private lastRecordId='';
  private floatingWindow:ClassroomFloatingWindow|null=null;
  attachWindow(win:BrowserWindow){if(!this.floatingWindow)this.floatingWindow=new ClassroomFloatingWindow(()=>!!this.current?.aiEnabled||!!this.floating().summary,()=>loadSettings(getDb()).floatingOpacity/100);this.floatingWindow.attach(win);}
  applyFloatingOpacity(){this.floatingWindow?.applyOpacity();}
  floating():ClassroomFloatingSnapshot{
    let record=this.current;
    if(!record){const row=(getDb().prepare('SELECT document FROM classroom_records WHERE id=?').get(this.lastRecordId)??getDb().prepare('SELECT document FROM classroom_records ORDER BY updated_at DESC LIMIT 1').get()) as {document:string}|undefined;record=row?validateClassroom(JSON.parse(row.document)):null;}
    return {title:record?.title??'课堂知识点',state:this.state,answer:this.quickAnswer,summary:record?.summaries.filter(s=>s.text.trim()&&!s.error).at(-1)};
  }
  update(id:unknown,value:unknown,updatedAt:unknown){
    if(this.state!=='idle')throw Error('请先结束课堂并等待处理完成后编辑');
    const record=this.list().find(r=>r.id===id);if(!record)throw Error('课堂记录不存在');
    if(updatedAt!==record.updatedAt)throw Error('课堂记录已变化，请重新打开编辑');
    const patch=value as ClassroomEdit;
    if(!patch||typeof patch.title!=='string'||!Array.isArray(patch.chunkTexts)||!Array.isArray(patch.summaryTexts)||patch.chunkTexts.length!==record.chunks.length||patch.summaryTexts.length!==record.summaries.length||[...patch.chunkTexts,...patch.summaryTexts].some(t=>typeof t!=='string'))throw Error('课堂编辑参数无效');
    const next={...record,title:patch.title.trim(),chunks:record.chunks.map((c,i)=>({...c,text:patch.chunkTexts[i]!})),summaries:record.summaries.map((s,i)=>{const row={...s,text:patch.summaryTexts[i]!,edited:true};delete row.error;return row;}),finalSummary:record.finalSummary?{...record.finalSummary,outdated:true}:undefined};
    validateClassroom(next);this.save(next);
  }
  async remove(id:unknown){if(this.state!=='idle')throw Error('请先结束课堂并等待处理完成后删除');if(typeof id!=='string')throw Error('课堂参数无效');getDb().prepare('DELETE FROM classroom_records WHERE id=?').run(id);await this.tasks.remove(id);}
  private error='';private device='';private finishing=false;
  private drain:Promise<void>=Promise.resolve();private resolveDrain=()=>{};private quitting=false;
  constructor(private ai:AIService){
    for(const record of this.list()){
      let changed=false;
      if(record.aiEnabled)for(const window of summaryWindows(record.chunks,record.summaries.at(-1)?.end??0,true)){record.summaries.push({start:window.start,end:window.end,text:'',error:'上次课堂意外中断，请重试本段纪要'});changed=true;}
      for(const row of record.summaries)if(!row.text&&!row.error&&!row.edited){row.error='上次摘要生成中断，请重试';changed=true;}
      if(record.finalSummary&&!record.finalSummary.noteId&&!record.finalSummary.error){record.finalSummary.error='上次课堂总结中断，请重试生成笔记';changed=true;}
      if(changed)this.save(record);
    }
    app.on('before-quit',event=>{if(this.state==='idle')return;event.preventDefault();if(this.quitting)return;this.quitting=true;this.tasks.cancelAll();void this.stop().finally(()=>{this.quitting=false;app.quit();});});
  }
  private runtime(){return speechRuntime();}
  status():ClassroomStatus {return {installed:speechReady(),modelLabel:speechConfig().engine==='qwen3-asr'?'Qwen3-ASR-0.6B':'SenseVoice INT8',state:this.state,activeId:this.current?.id??null,error:this.error,device:this.device};}
  list():ClassroomRecord[]{return (getDb().prepare('SELECT document FROM classroom_records ORDER BY updated_at DESC').all() as {document:string}[]).map(r=>validateClassroom(JSON.parse(r.document)));}
  private save(record:ClassroomRecord){assertWritable();record.updatedAt=new Date().toISOString();validateClassroom(record);getDb().prepare('INSERT INTO classroom_records(id,document,updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document,updated_at=excluded.updated_at').run(record.id,JSON.stringify(record),record.updatedAt);}
  private async summarize(record:ClassroomRecord,index:number){
    const row=record.summaries[index]!;
    try {
      const text=record.chunks.filter(c=>c.end>row.start&&c.start<row.end).map(c=>c.text).filter(Boolean).join('\n');
      row.text=text.trim()?await this.ai.summarizeClassroom(text,record.summaries.slice(0,index).filter(s=>!s.error).map(s=>s.text).join('\n')):'本段没有可识别人声。';
      delete row.error;
    }catch(e){row.error=e instanceof Error?e.message:'摘要生成失败';row.text='';}
    this.save(record);
  }
  private schedule(record:ClassroomRecord,flush=false){
    if(!record.aiEnabled)return;
    const covered=record.summaries.at(-1)?.end??0;
    for(const window of summaryWindows(record.chunks,covered,flush)){
      const index=record.summaries.length;
      record.summaries.push({start:window.start,end:window.end,text:window.text.trim()?'':'本段没有可识别人声。'});
      this.save(record);
      if(window.text.trim())this.queue=this.queue.then(()=>this.summarize(record,index)).catch(e=>{this.error=String(e);});
    }
  }
  private async createFinalNote(record:ClassroomRecord, project?: ClassroomProjectContext){
    if(!record.aiEnabled||!record.chunks.some(c=>c.text.trim()))return;
    if(record.finalSummary?.noteId&&getNote(record.finalSummary.noteId)){await this.tasks.markDone(record.id);return;}
    delete record.awaitingFinalSummary;
    record.finalSummary={markdown:project ? '' : record.finalSummary?.markdown??''};this.save(record);
    const source=record.chunks.filter(c=>c.text.trim()).map(c=>`[${c.start.toFixed(1)}–${c.end.toFixed(1)}秒] ${c.text}`).join('\n\n');
    let task;
    try{task=await this.tasks.begin(record.id,source,project?.manifest??null);}
    catch(error){
      record.finalSummary.error=error instanceof Error?error.message:String(error);
      this.save(record);throw error;
    }
    try{
      if(!record.finalSummary.markdown){
        record.finalSummary.markdown=await this.ai.summarizeClassroomFinal(source, project, task.options);this.save(record);
      }
      task.options.signal?.throwIfAborted();
      getDb().transaction(()=>{
        const course=listCourses().find(c=>c.name==='课堂总结')??createCourse({name:'课堂总结',language:'text',track:'other',description:'课堂结束后生成的知识点 Markdown 笔记'});
        const note=createNote({courseId:course.id,title:(record.title+' · 知识点总结').slice(0,200),language:'text',tags:['课堂总结'],contentJson:this.finalNoteDoc(record)});
        record.finalSummary!.noteId=note.id;this.save(record);
      })();
      for(const win of BrowserWindow.getAllWindows()){try{win.webContents.send('maji:classroom:note-created');}catch{/* The note is already saved even if a window closed. */}}
      await task.finish().catch(()=>{this.error='总结已保存，但任务状态写入失败，请检查磁盘空间';});
    }catch(e){
      delete record.finalSummary.noteId;
      record.finalSummary.error=(e instanceof Error?e.message:String(e)).slice(0,2000);
      this.save(record);
      await task.finish(e);
    }
  }
  private finalNoteDoc(record:ClassroomRecord){return JSON.stringify(doc(heading(1,record.title+' · 知识点总结'),paragraph('以下为 AI 整理的课堂知识点，术语及代码请结合原文核对。可从笔记工具栏复制或导出 Markdown。'),...markdownToDoc(record.finalSummary!.markdown).content));}
  repairNoteFormat(id:unknown){
    if(this.state!=='idle')throw Error('请先结束课堂并等待处理完成');
    const record=this.list().find(r=>r.id===id),noteId=record?.finalSummary?.noteId;
    if(!record||!noteId)throw Error('未找到课堂总结笔记');
    const note=getNote(noteId);if(!note)throw Error('总结笔记不存在或已删除');
    const content=(JSON.parse(note.contentJson) as {content?:DocNode[]}).content;
    // Only convert the known legacy template; never overwrite a manually edited note.
    if(content?.length!==3||content[0]?.type!=='heading'||content[1]?.type!=='paragraph'||content[1].content?.map(n=>n.text??'').join('')!=='以下为 AI 整理的课堂知识点，术语及代码请结合原文核对。代码框可一键复制完整 Markdown。'||content[2]?.type!=='codeBlock'||content[2].attrs?.language!=='text'||content[2].content?.map(n=>n.text??'').join('')!==record.finalSummary!.markdown)throw Error('笔记已编辑或已是排版格式，为保护内容未作修改');
    updateNote(noteId,{contentJson:JSON.stringify(doc(content![0]!,paragraph('以下为 AI 整理的课堂知识点，术语及代码请结合原文核对。可从笔记工具栏复制或导出 Markdown。'),...markdownToDoc(record.finalSummary!.markdown).content))});
    for(const win of BrowserWindow.getAllWindows()){try{win.webContents.send('maji:classroom:note-created');}catch{/* Saved independently of the window. */}}
  }
  async finalize(id:unknown, project?: ClassroomProjectContext){
    if(this.state!=='idle')throw Error('请先结束课堂并等待处理完成');
    if(typeof id!=='string')throw Error('课堂参数无效');
    const record=this.list().find(r=>r.id===id);if(!record||!record.aiEnabled)throw Error('本课堂未开启 AI 纪要');
    const release=holdBackgroundWrites();this.state='stopping';this.drain=new Promise(resolve=>{this.resolveDrain=resolve;});
    try{await this.createFinalNote(record, project);}finally{release();this.state='idle';this.resolveDrain();}
  }
  async resumeFinal(id:unknown){
    if(typeof id!=='string')throw Error('课堂参数无效');
    const record=this.list().find(row=>row.id===id);
    if(!record)throw Error('课堂不存在');
    const source=record.chunks.filter(c=>c.text.trim()).map(c=>`[${c.start.toFixed(1)}–${c.end.toFixed(1)}秒] ${c.text}`).join('\n\n');
    const manifest=await this.tasks.resumeManifest(id,source);
    return this.finalize(id,manifest?projectContext(manifest):undefined);
  }
  async retry(id:unknown,index:unknown){
    if(this.state!=='idle')throw Error('请先结束课堂并等待处理完成');
    if(typeof id!=='string'||!Number.isSafeInteger(index))throw Error('课堂分段参数无效');
    const record=this.list().find(r=>r.id===id),i=Number(index);
    if(!record||!record.summaries[i]?.error)throw Error('未找到失败的纪要');
    const release=holdBackgroundWrites();this.state='stopping';this.drain=new Promise(resolve=>{this.resolveDrain=resolve;});try{await this.summarize(record,i);}finally{release();this.state='idle';this.resolveDrain();}
  }
  async start(value:unknown,source:unknown,aiEnabled:unknown,file?:string):Promise<string>{
    if(this.state!=='idle')throw Error('已有课堂任务正在运行');
    if(isSpeechMaintenance())throw Error('语音模型任务正在运行，请完成后开始课堂');
    if(typeof value!=='string'||!value.trim()||value.length>200||!['system','microphone','file'].includes(String(source))||typeof aiEnabled!=='boolean')throw Error('课堂参数无效');
    if(!this.status().installed)throw Error('本地模型未安装，请按课堂纪要文档安装');
    if(aiEnabled&&!(await this.ai.getSettings()).configured)throw Error('请先配置 AI 服务，或关闭自动 AI 纪要');
    if(this.state!=='idle')throw Error('已有课堂任务正在启动');
    if(isSpeechMaintenance())throw Error('语音模型任务正在运行，请完成后开始课堂');
    const release=holdBackgroundWrites();
    const now=new Date().toISOString(),record:ClassroomRecord={id:'class_'+randomUUID(),title:value.trim(),createdAt:now,updatedAt:now,chunks:[],summaries:[],aiEnabled};
    this.quickAnswer=undefined;
    this.current=record;this.lastRecordId=record.id;this.error='';this.device='';this.state='starting';this.runningState=source==='file'?'importing':'recording';this.queue=Promise.resolve();this.finishing=false;
    this.drain=new Promise(resolve=>{this.resolveDrain=resolve;});
    try {
      this.save(record);
      const script=join(this.runtime(),'worker.py');mkdirSync(this.runtime(),{recursive:true});writeFileSync(script,readFileSync(join(app.getAppPath(),'speech','worker.py')));
      const config=speechConfig();
      const args=[script,'--model',speechModel(),'--engine',config.engine,'--device',config.device,'--source',String(source)];if(file)args.push('--file',file);
      if(source==='system'&&aiEnabled)args.push('--quick-questions');
      const child=spawn(speechPython(config.engine),args,{windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,PYTHONUTF8:'1'}});this.child=child;
      let stderr='';child.stderr.on('data',b=>{stderr=(stderr+String(b)).slice(-2000);});
      const lines=createInterface({input:child.stdout});
      lines.on('line',line=>{try{
        if(line.length>50000)throw Error('转写返回内容过长');
        const data=JSON.parse(line);
        if(data.type==='ready'){this.device=String(data.device);if(this.state==='starting')this.state=source==='file'?'importing':'recording';}
        if(data.type==='paused'&&this.state==='pausing')this.state='paused';
        if(data.type==='resumed'&&this.state==='resuming')this.state=this.runningState;
        if(data.type==='chunk'){
          const row={start:Number(data.start),end:Number(data.end),text:String(data.text)};
          if(row.start<(record.chunks.at(-1)?.end??0)-0.01)throw Error('转写时间顺序无效');
          validateClassroom({...record,chunks:[...record.chunks,row]});record.chunks.push(row);this.save(record);this.schedule(record);
          if(source==='system'&&aiEnabled)this.answerQuestion(record);
        }
        if(data.type==='error'){this.error=String(data.message).slice(0,2000);child.kill();}
      }catch(e){this.error=e instanceof Error?e.message:String(e);child.kill();}});
      const finish=async(code:number|null)=>{
        if(this.finishing)return;this.finishing=true;this.state='stopping';
        if(code!==0&&!this.error)this.error=stderr||'本地转写进程退出，请检查音频设备';
        try{this.schedule(record,true);await this.queue;if(code===0&&!this.error&&record.aiEnabled&&record.chunks.some(chunk=>chunk.text.trim()))record.awaitingFinalSummary=true;this.save(record);}catch(e){this.error=String(e);}finally{release();lines.close();this.child=null;this.current=null;this.state='idle';this.resolveDrain();}
      };
      child.on('error',e=>{this.error=e.message;void finish(1);});child.on('close',code=>void finish(code));
      return record.id;
    }catch(e){release();this.child?.kill();this.child=null;this.current=null;this.state='idle';this.resolveDrain();throw e;}
  }
  async stop(){if(this.child){this.state='stopping';if(!this.child.stdin.destroyed)this.child.stdin.write('stop\n');}await this.drain;}
  async pause(){
    if(!this.child||!['recording','importing'].includes(this.state)||this.child.stdin.destroyed)throw Error('当前任务不能暂停');
    const previous=this.state;this.state='pausing';
    try{await new Promise<void>((resolve,reject)=>this.child!.stdin.write('pause\n',error=>error?reject(error):resolve()));}catch(e){if(this.state==='pausing')this.state=previous;throw e;}
  }
  async resume(){
    if(!this.child||this.state!=='paused'||this.child.stdin.destroyed)throw Error('当前任务未暂停');
    this.state='resuming';
    try{await new Promise<void>((resolve,reject)=>this.child!.stdin.write('resume\n',error=>error?reject(error):resolve()));}catch(e){if(this.state==='resuming')this.state='paused';throw e;}
  }
  async importAudio(title:unknown,aiEnabled:unknown){
    if(this.state!=='idle')throw Error('请先结束当前课堂');
    const result=await dialog.showOpenDialog({title:'导入课堂录音',properties:['openFile'],filters:[{name:'录音文件',extensions:['wav','flac','ogg','mp3']} ]});
    if(result.canceled||!result.filePaths[0])return null;
    return this.start(title,'file',aiEnabled,result.filePaths[0]);
  }
  async control(command:unknown,value:unknown){const v=value as Record<string,unknown>|undefined;
    if(command==='status')return this.status();if(command==='list')return this.list();
    if(command==='start')return this.start(v?.title,v?.source,v?.aiEnabled);
    if(command==='import')return this.importAudio(v?.title,v?.aiEnabled);
    if(command==='finalTask')return this.tasks.status(String(v?.id));
    if(command==='cancelFinal')return this.tasks.cancel(String(v?.id));
    if(command==='resumeFinal')return this.resumeFinal(v?.id);
    if(command==='finalAnalysis')return this.tasks.analysis(String(v?.id),v?.path);
    if(command==='stop')return this.stop();if(command==='retry')return this.retry(v?.id,v?.index);
    if(command==='pause')return this.pause();if(command==='resume')return this.resume();
    if(command==='repairNoteFormat')return this.repairNoteFormat(v?.id);
    if(command==='update')return this.update(v?.id,v?.patch,v?.updatedAt);if(command==='remove')return this.remove(v?.id);
    if(command==='floating')return this.floating();if(command==='restoreMain')return this.floatingWindow?.restore();if(command==='hideFloating')return this.floatingWindow?.hide();
    throw Error('未知课堂操作');
  }
}
