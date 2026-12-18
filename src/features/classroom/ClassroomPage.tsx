import { useEffect, useRef, useState } from 'react';
import { Mic, Plus, Square, Upload, Download, Sparkles, Pause, Play, Copy, Pencil, Trash2 } from 'lucide-react';
import {useNavigate} from 'react-router-dom';
import {useLibrary} from '../../app/LibraryProvider';
import {ROUTES} from '../../app/routes';
import { useToast } from '../../app/ToastProvider';
import { exportNoteAsMarkdown } from '../notes/exportNote';
import { Button } from '../../components/ui/Button';
import { Modal } from '../../components/ui/Modal';
import type { ClassroomRecord, ClassroomStatus,ClassroomEdit } from '../../lib/classroom';
import { transcriptGroups } from '../../lib/classroom';
import { SummaryTaskPanel } from './SummaryTaskPanel';
import { ClassroomSummaryDialog } from './ClassroomSummaryDialog';
import styles from './classroom.module.css';
const time=(s:number)=>`${Math.floor(s/60).toString().padStart(2,'0')}:${Math.floor(s%60).toString().padStart(2,'0')}`;
const names={idle:'未在录音',starting:'正在加载模型',recording:'正在录音与转写',importing:'正在导入转写',pausing:'正在暂停',paused:'已暂停',resuming:'正在继续',stopping:'正在结束并整理课堂笔记'};
export function ClassroomPage(){
 const api=window.maji?.classroom;
 const navigate=useNavigate(),{refresh,loadNote}=useLibrary();
 const toast = useToast();
 const [copied,setCopied]=useState('');
 const [summaryId, setSummaryId] = useState<string | null>(null);
 const dismissedSummaries = useRef(new Set<string>());
 const [editing,setEditing]=useState<ClassroomRecord|null>(null),[edit,setEdit]=useState<ClassroomEdit>({title:'',chunkTexts:[],summaryTexts:[]}),[deleting,setDeleting]=useState<ClassroomRecord|null>(null);
 const [rows,setRows]=useState<ClassroomRecord[]>([]),[status,setStatus]=useState<ClassroomStatus>({installed:false,state:'idle',activeId:null,error:'',device:''});
 const [selected,setSelected]=useState(''),[error,setError]=useState(''),[open,setOpen]=useState(false),[title,setTitle]=useState(''),[source,setSource]=useState<'system'|'microphone'>('system'),[ai,setAI]=useState(true),[importing,setImporting]=useState(false),[busy,setBusy]=useState(false);
 const live=useRef(true),polling=useRef(false),locked=useRef(false);
 const record=rows.find(r=>r.id===selected)??rows[0],active=status.state!=='idle';
 const summaryRecord = rows.find(row => row.id === summaryId);
 useEffect(() => {
   if (active || summaryId || busy) return;
   const pending = rows.find(row => row.awaitingFinalSummary && !dismissedSummaries.current.has(row.id));
   if (pending) setSummaryId(pending.id);
 }, [active, busy, rows, summaryId]);
 const groups=record?transcriptGroups(record.chunks):[];
 const starts=[...new Set([...groups.map(g=>g.start),...(record?.summaries.map(s=>s.start)??[])])].sort((a,b)=>a-b);
 useEffect(()=>{live.current=true;
   const poll=async()=>{if(!api||polling.current)return;polling.current=true;try{const [s,r]=await Promise.all([api.status(),api.list()]);if(live.current){setStatus(s);setRows(r);}}catch(e){if(live.current)setError(String(e));}finally{polling.current=false;}};
   void poll();const timer=setInterval(()=>void poll(),1500);return()=>{live.current=false;clearInterval(timer);};
 },[api]);
 async function run(action:()=>Promise<unknown>){if(locked.current)return;locked.current=true;setBusy(true);setError('');try{await action();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{locked.current=false;if(live.current)setBusy(false);}}
 async function start(){if(!api)return;await run(async()=>{const id=importing?await api.importAudio(title,ai):await api.start(title,source,ai);if(id){setSelected(id);setOpen(false);setStatus(s=>({...s,state:'starting',activeId:id}));}});}
 async function exportForXmind(noteId: string) {
   await run(async () => {
     const note = await loadNote(noteId);
     if (!note) throw new Error('找不到总结笔记，可能已被删除');
     const result = await exportNoteAsMarkdown(note.title, note.contentJson, 'xmind');
     toast.show({
       message: result.saved ? `${result.message}。在 Xmind 中选择「文件 → 导入 → Markdown」。` : result.message,
       tone: result.saved ? 'success' : 'info',
     });
   });
 }
 function download(){if(!record)return;const text=`# ${record.title}\n\n${record.summaries.map(s=>`## ${time(s.start)}–${time(s.end)}\n${s.error?'生成失败：'+s.error:s.text||'等待生成'}`).join('\n\n')}\n\n# 转写原文\n\n${record.chunks.filter(c=>c.text).map(c=>`[${time(c.start)}–${time(c.end)}] ${c.text}`).join('\n\n')}`;const url=URL.createObjectURL(new Blob([text],{type:'text/markdown;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=record.title.replace(/[<>:"/\\|?*]/g,'_')+'.md';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
 return <section className={styles.page} data-scroll-container>
  <header className={styles.header}><div><h1><Mic size={24}/>课堂纪要</h1><p>听课时记录原文，每两分钟只整理关键知识点。</p></div><div className={styles.actions}><Button icon={Upload} variant="secondary" disabled={!api||!status.installed||active||busy} onClick={()=>{setTitle('课堂录音 '+new Date().toLocaleDateString());setImporting(true);setOpen(true);}}>导入录音</Button><Button icon={Plus} disabled={!api||!status.installed||active||busy} onClick={()=>{setTitle('课堂纪要 '+new Date().toLocaleDateString());setImporting(false);setOpen(true);}}>开始课堂</Button></div></header>
  <div className={styles.status} role="status"><span className={active&&status.state!=='paused'?styles.dotActive:styles.dot}/><strong>{names[status.state]}</strong><span>{status.installed?(status.modelLabel??'SenseVoice INT8')+' · 本地转写':'本地模型未就绪'}</span>{status.device&&<small>设备：{status.device}</small>}{['recording','importing','pausing','paused','resuming'].includes(status.state)&&<Button icon={status.state==='paused'?Play:Pause} disabled={busy||status.state==='pausing'||status.state==='resuming'} variant="secondary" onClick={()=>void run(()=>status.state==='paused'?api!.resume():api!.pause())}>{status.state==='paused'?'继续转录':'暂停转录'}</Button>}{status.state==='paused'&&<small>暂停期间不采集新音频，已录内容继续处理；继续后接在本次记录中。</small>}{active&&<Button icon={Square} disabled={busy||status.state==='stopping'} variant="secondary" onClick={()=>void run(()=>api!.stop())}>结束课堂</Button>}</div>
  {!api&&<p className={styles.notice}>请在新版桌面应用中使用本地录音；浏览器只展示模块界面。</p>}
  {api&&!status.installed&&<p className={styles.notice}>请安装本地模型与 Python 运行环境，参见项目 docs/classroom-minutes.md。安装后无需网络即可转写。</p>}
  {(error||status.error)&&<p className={styles.error} role="alert">{error||status.error}</p>}
  <div className={styles.layout}><aside className={styles.list} aria-label="课堂记录">{rows.map(r=><button key={r.id} aria-pressed={record?.id===r.id} onClick={()=>setSelected(r.id)}><strong>{r.title}</strong><small>{new Date(r.createdAt).toLocaleString()} · {r.summaries.length} 段纪要</small>{status.activeId===r.id&&<span>正在记录</span>}</button>)}{!rows.length&&<p>每次课堂独立保存，结束后可随时回来查看。</p>}</aside>
   <main className={styles.main}>{record?<><div className={styles.recordHeader}><div><h2>{record.title}</h2><small>{record.chunks.length} 段转写 · {record.aiEnabled?'自动 AI 纪要已开启':'仅本地转写'}</small></div><div className={styles.actions}><Button icon={Pencil} variant="secondary" disabled={!api||active||busy} onClick={()=>{setError('');setEditing(record);setEdit({title:record.title,chunkTexts:record.chunks.map(c=>c.text),summaryTexts:record.summaries.map(s=>s.text)});}}>编辑课堂</Button><Button icon={Trash2} variant="secondary" disabled={!api||active||busy} onClick={()=>{setError('');setDeleting(record);}}>删除课堂</Button><Button icon={Download} variant="secondary" onClick={download}>导出 Markdown</Button></div></div>
   {api && <SummaryTaskPanel key={record.id} id={record.id} onResume={async()=>{
     await api.resumeFinal(record.id);setRows(await api.list());await refresh();
   }} />}
   {record.finalSummary?.outdated&&<p className={styles.notice}>本课堂内容已编辑，之前生成的总结笔记保留原样，请按需在笔记中修改。</p>}
   {record.finalSummary&&<article className={styles.card} aria-label="整堂课知识点总结"><h3>整堂课知识点总结</h3>{record.finalSummary.error&&<p className={styles.error} role="alert">{record.finalSummary.error}</p>}{!record.finalSummary.markdown&&!record.finalSummary.error&&<p>正在汇总全部原文并保存笔记…</p>}{record.finalSummary.markdown&&<><p>已整理为 Markdown，可复制或打开笔记查看。</p><pre className={styles.finalMarkdown}>{record.finalSummary.markdown}</pre><Button icon={Copy} variant="secondary" onClick={()=>void run(async()=>{await navigator.clipboard.writeText(record.finalSummary!.markdown);setCopied(record.id);})}>{copied===record.id?'已复制 Markdown':'复制 Markdown'}</Button></>}{record.finalSummary.noteId&&<Button variant="secondary" onClick={()=>void run(async()=>{await refresh();navigate(ROUTES.note(record.finalSummary!.noteId!));})}>打开总结笔记</Button>}
   {api && record.finalSummary.noteId && (
     <Button icon={Download} variant="secondary" disabled={busy} onClick={() => void exportForXmind(record.finalSummary!.noteId!)}>
       导出 Xmind 用 Markdown
     </Button>
   )}{record.finalSummary.error&&<Button disabled={busy||active} onClick={() => setSummaryId(record.id)}>重试生成总结笔记</Button>}</article>}
   {record.finalSummary?.noteId&&<Button variant="secondary" disabled={busy||active} onClick={()=>void run(async()=>{await api!.repairNoteFormat(record.id);await refresh();navigate(ROUTES.note(record.finalSummary!.noteId!));})}>修复旧笔记格式</Button>}
   {!record.finalSummary&&record.aiEnabled&&!active&&record.chunks.some(c=>c.text.trim())&&<Button disabled={busy} variant="secondary" onClick={() => setSummaryId(record.id)}>生成整堂课总结笔记</Button>}
   {starts.length===0&&<div className={styles.empty}><Sparkles/><h3>{record.aiEnabled?'等待下一段关键知识点':'原文仅在本机转写和保存'}</h3><p>{record.aiEnabled?'累计两分钟后生成 80～150 字摘要；结束课堂会处理不足两分钟的尾段。':'本课堂未开启 AI 纪要，不会向 AI 服务发送文字。'}</p></div>}
   {starts.map(start=>{const group=groups.find(g=>g.start===start),i=record.summaries.findIndex(s=>s.start===start),s=record.summaries[i];return <article key={`${record.id}-${start}`} className={styles.card}><header><strong>{time(start)}–{time(s?.end??group!.end)}</strong><span>{record.aiEnabled?'关键知识点':'转写原文'}</span></header>{s?.error?<><p role="alert" className={styles.error}>{s.error}</p><Button disabled={busy||active} onClick={()=>void run(()=>api!.retry(record.id,i))}>重试本段纪要</Button></>:<p className={styles.summary}>{s?s.text||(s.edited?'本段知识点已清空。':'正在整理本段知识点…'):record.aiEnabled?'本段正在记录，满两分钟后整理知识点。':'本段仅在本机转写和保存。'}</p>}<details><summary>查看本段原文</summary>{group?.chunks.map(c=><p key={c.start}><time>{time(c.start-start)}</time>{c.text}</p>)}{!group&&<p>本段没有可识别的原文。</p>}</details></article>;})}
   </>:<div className={styles.empty}><Mic size={36}/><h2>把课堂重点留下来</h2><p>电脑声音、麦克风或录音文件 → 本地转写 → 两分钟精简纪要。</p><p>类名、注解和方法名仍需核对；不会自动补写老师未讲的代码。</p></div>}</main></div>
  {summaryRecord && api && <ClassroomSummaryDialog
    key={summaryRecord.id}
    id={summaryRecord.id}
    title={summaryRecord.title}
    onClose={() => {
      dismissedSummaries.current.add(summaryRecord.id);
      setSummaryId(null);
    }}
    onFinalize={async (fileIds,resume) => {
      if(resume)await api.resumeFinal(summaryRecord.id);
      else await api.finalize(summaryRecord.id,fileIds);
      const updated=await api.list();
      setRows(updated);
      const failure=updated.find(row=>row.id===summaryRecord.id)?.finalSummary?.error;
      if(failure)throw Error(failure);
      dismissedSummaries.current.add(summaryRecord.id);
      setSelected(summaryRecord.id);
      setSummaryId(null);
      setRows(await api.list());
    }}
  />}
  <Modal open={open} title={importing?'导入课堂录音':'开始课堂纪要'} onClose={()=>{if(!busy)setOpen(false);}} footer={<><Button variant="secondary" disabled={busy} onClick={()=>setOpen(false)}>取消</Button><Button disabled={busy||!title.trim()} onClick={()=>void start()}>{busy?'正在准备…':importing?'选择录音':'开始录音'}</Button></>}>
   <div className={styles.form}><label>课堂名称<input aria-label="课堂名称" value={title} maxLength={200} onChange={e=>setTitle(e.target.value)}/></label>{!importing&&<label>录音来源<select aria-label="录音来源" value={source} onChange={e=>setSource(e.target.value as 'system'|'microphone')}><option value="system">电脑声音（腾讯会议、网课）</option><option value="microphone">默认麦克风</option></select></label>}
   <label className={styles.check}><input type="checkbox" checked={ai} onChange={e=>setAI(e.target.checked)}/>生成 AI 纪要并在电脑声音模式下显示课堂问答</label><p>音频由本地模型识别，不上传音频。开启 AI 纪要后，本课堂转写文字与相关前文（课堂问答使用开头和近两分钟的内容）会发送到你配置的 AI 服务；未开启则仅保存在本机。请确认你有权记录课堂内容。</p><p>默认不保存原始录音，保留带时间的转写与纪要。录音期间可切换页面，关闭应用会停止记录。</p>{error&&<p className={styles.error} role="alert">{error}</p>}</div>
  </Modal>
  <Modal open={!!editing} title="编辑课堂记录" onClose={()=>{if(!busy)setEditing(null);}} footer={<><Button variant="secondary" disabled={busy} onClick={()=>setEditing(null)}>取消</Button><Button disabled={busy||!edit.title.trim()} onClick={()=>void run(async()=>{await api!.update(editing!.id,edit,editing!.updatedAt);setRows(await api!.list());setEditing(null);})}>保存修改</Button></>}>
   <div className={styles.form}><label>课堂标题<input aria-label="课堂标题" maxLength={200} value={edit.title} onChange={e=>setEdit(v=>({...v,title:e.target.value}))}/></label><p>修改标题、知识点和原文；分段时间保持不变，已生成的总结笔记不会被覆盖。</p>{editing?.summaries.map((s,i)=><label key={'summary'+i}>知识点 {time(s.start)}–{time(s.end)}<textarea rows={4} maxLength={20000} value={edit.summaryTexts[i]} onChange={e=>setEdit(v=>({...v,summaryTexts:v.summaryTexts.map((t,j)=>j===i?e.target.value:t)}))}/></label>)}{editing?.chunks.map((c,i)=><label key={'chunk'+i}>原文 {time(c.start)}–{time(c.end)}<textarea rows={4} maxLength={20000} value={edit.chunkTexts[i]} onChange={e=>setEdit(v=>({...v,chunkTexts:v.chunkTexts.map((t,j)=>j===i?e.target.value:t)}))}/></label>)}{error&&<p role="alert" className={styles.error}>{error}</p>}</div>
  </Modal>
  <Modal open={!!deleting} title="删除课堂记录" onClose={()=>{if(!busy)setDeleting(null);}} footer={<><Button variant="secondary" disabled={busy} onClick={()=>setDeleting(null)}>取消</Button><Button disabled={busy} onClick={()=>void run(async()=>{await api!.remove(deleting!.id);setRows(await api!.list());setSelected('');setDeleting(null);})}>确认删除</Button></>}><p>删除「{deleting?.title}」及本条转写、纪要？已生成的总结笔记将保留。此操作无法撤销。</p>{error&&<p role="alert" className={styles.error}>{error}</p>}</Modal>
 </section>;
}
