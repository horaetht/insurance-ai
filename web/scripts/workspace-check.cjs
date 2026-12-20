const {chromium}=require('playwright'),assert=require('node:assert');
(async()=>{
const b=await chromium.launch({args:['--no-sandbox']})
for(const width of [375,820,1440]){
 const p=await b.newPage({viewport:{width,height:820}})
 p.setDefaultTimeout(2000)
 await p.setContent('<iframe sandbox="allow-scripts" style="width:96%;height:700px"></iframe>')
 await p.evaluate(html=>document.querySelector('iframe').srcdoc=html,require('fs').readFileSync(require('path').join(__dirname,'../src/workspace.html'),'utf8'))
 const f=p.frameLocator('iframe'),click=s=>f.locator(s).first().click(),body=()=>f.locator('body').innerText()
 const check=async()=>assert(await f.locator('body').evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 await click('[data-done]');assert((await body()).includes('283,000'));await check()
 await click('[data-tab="1"]');await click('[data-edit="0"]');await check()
 await f.locator('#owner').selectOption('1');await click('[data-save]');await click('[data-tab="2"]');assert((await body()).includes('211,000'));await check()
 await click('[data-tab="3"]');await f.locator('#rate').fill('12.5');assert((await body()).includes('12,500'));await f.locator('#rate').fill('101');assert((await body()).includes('請檢查'));await check()
 await click('[data-tab="4"]');await click('[data-answer]');assert((await body()).includes('答對'));await check()
 console.log(width,'pass')
}
await b.close()
})().catch(e=>{console.error(e);process.exit(1)})
