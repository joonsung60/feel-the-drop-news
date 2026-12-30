import {readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {supabaseAdmin as db} from '../lib/supabase-admin'
import {generateFromSuggestion} from '../lib/jobs/generate-from-suggestion'
import {buildArticleCardMessage} from '../lib/telegram-article-card'
import {sendTelegramMessage} from '../lib/telegram'

type Source={url:string,title:string,headline:string,body:string,published_at:string|null,route:string,country:string}
const dir=process.argv[2]
if(!dir) throw Error('Run directory required')
const batch=new Date(Date.now()+9*3600000).toISOString().slice(0,10)
if(!/^[a-z0-9-]+$/i.test(batch))throw Error('Invalid batch')
const file=dir+'/'+batch+'-delivery.json'
function save(path:string,value:unknown){
  writeFileSync(path+'.tmp',JSON.stringify(value,null,2),{mode:0o600})
  renameSync(path+'.tmp',path)
}
function checked<T>(r:{data:T,error:{message:string}|null}){
  if(r.error) throw Error(r.error.message)
  return r.data!
}
let ownModel=false
async function idle(){
  const now=new Date()
  if(now.getMinutes()%30>=10 && now.getMinutes()%30<16)throw Error('press window')
  if(now.getHours()===15 || (now.getHours()===14 && now.getMinutes()>=50))throw Error('daily window')
  if(execFileSync('ps',['-eo','args='],{encoding:'utf8'}).split('\n').some(line=>/\b(kpop-run|kpop-trial|daily-pipeline)\.ts\b/.test(line) && !line.includes('bash')))throw Error('another pipeline active')
  if(!ownModel && execFileSync('ollama',['ps'],{encoding:'utf8'}).trim().split('\n').length>1)throw Error('Ollama occupied')

  for(const name of ['daily','press']){
    const state=execFileSync('systemctl',['show','feel-the-drop-'+name+'.service','-p','ActiveState','--value'],{encoding:'utf8'}).trim()
    if(state!=='inactive') throw Error(name+' '+state)
  }
  if(checked(await db.from('job_queue').select('status').in('status',['processing','pending']).limit(1)).length) throw Error('queue busy')
  const runs=checked(await db.from('daily_pipeline_runs').select('runner_lease_expires_at,status').in('status',['collecting','clearing','suggesting','enqueueing','waiting']))
  if(runs.some(r=>!r.runner_lease_expires_at || Date.parse(r.runner_lease_expires_at)>Date.now())) throw Error('daily busy')
}
type Item={source:Source,id:string,raw?:string,article?:string,delivery?:string,error?:string,seconds?:number,started?:string}
async function main(){
  const sources:Source[]=JSON.parse(readFileSync(dir+'/selected.json','utf8'))
  if(!process.argv.includes('--deliver'))return
  const token=process.env.BOT_TOKEN,chat=process.env.ALLOWED_USERS?.trim()
  if(!token||!chat||!/^\d+$/.test(chat))throw Error('Single operator required')
  const items:Item[]=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):sources.slice(0,10).map(source=>({source,id:randomUUID()}))
  if(!items.length)return
  if(items.every(i=>i.delivery==='sent' || i.error && !i.delivery))return
  save(file,items)
  if(items.some(i=>i.delivery==='reserved'))throw Error('Unconfirmed delivery, check operator chat before retry')
  for(const item of items){
    if(item.delivery || item.error)continue
    await idle()
    const s=item.source
    item.started=new Date().toISOString()
    save(file,items)
    const title=s.headline||s.title
    try{
      if(!item.raw){
        const existing=checked(await db.from('raw_articles').select('id').eq('url',s.url).limit(1))
        const date=Date.parse(s.published_at||'')
        item.raw=existing[0]?.id || checked(await db.from('raw_articles').insert({
          source_id:null,origin:'correspondent',ingestion_run_id:item.id,ingestion_source:'expansion:'+s.route,
          title,url:s.url,content:s.body,image_url:null,
          published_at:Number.isFinite(date)?new Date(date).toISOString():null,suggestion_state:'used'
        }).select('id').single()).id
        save(file,items)
      }
      if(!checked(await db.from('suggested_clusters').select('id').eq('id',item.id).limit(1)).length){
        checked(await db.from('suggested_clusters').insert({id:item.id,topic:title,keywords:[s.country],article_ids:[item.raw],status:'approved'}))
      }
      const {article}=await generateFromSuggestion(item.id)
      item.article=String(article.id)
      if(article.published!==false)throw Error('Not private')
      ownModel=true
      const draft=checked(await db.from('articles').select('id,title,content,tags,published,cluster_id').eq('id',item.article).eq('published',false).single())
      save(dir+'/'+draft.id+'.json',draft)
      const card=buildArticleCardMessage(draft,'publish:'+draft.id,'delete:'+draft.id)
      delete item.error
      item.delivery='reserved'
      save(file,items)
      await sendTelegramMessage(token,chat,card.text,card.replyMarkup)
      item.delivery='sent'
    }catch(e){item.error=e instanceof Error?e.message:'failed'}
    item.seconds=(Date.now()-Date.parse(item.started))/1000
    save(file,items)
    console.log(item.id,item.article,item.delivery,item.error)
    if(item.error && (!item.raw || item.article || item.delivery))process.exitCode=1
  }
  if(!items.some(i=>i.delivery==='sent'))process.exitCode=1
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
