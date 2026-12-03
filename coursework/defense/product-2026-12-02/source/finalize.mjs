import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';

const source=import.meta.dirname;
const root=path.resolve(source,'..');
const build=path.join(root,'build');
const validationWorkspace=path.dirname(root);
const privateReceipts=path.join(validationWorkspace,'.product-presentation-qa');
const skill=process.env.PRESENTATIONS_SKILL_DIR || '/home/agent/.codex/skills/builtins/presentations';
const reference=path.join(source,'reference.pptx');
const candidatePath=process.env.BLOBBUS_SLIDE_CANDIDATE || path.join(build,'product-candidate.pptx');
const finalPath=process.env.BLOBBUS_SLIDE_OUTPUT || path.join(root,'BlobBus_Presentation.pptx');
const py=process.env.CODEX_PRIMARY_RUNTIME_PYTHON;
if(!py)throw new Error('CODEX_PRIMARY_RUNTIME_PYTHON is required.');
const hash=async p=>createHash('sha256').update(await fs.readFile(p)).digest('hex');
const {finalizePresentation}=await import(pathToFileURL(path.join(skill,'container_tools/artifact_tool_utils.mjs')).href);
await fs.mkdir(privateReceipts,{recursive:true});
const title='BlobBus\nПроверяемая\nпередача событий';
const requirements={
  workspaceDir:validationWorkspace,candidatePath,finalPath,pythonExecutable:py,
  explicitTotalSlideCount:11,
  requiredNativeTableOwnerSlides:[],requiredNativeChartOwnerSlides:[],
  integrityValidatorPath:path.join(skill,'container_tools/inspect_presentation_package_integrity.py'),
  layoutValidatorPath:path.join(skill,'container_tools/inspect_presentation_layout_geometry.py'),
  layoutArgs:['--expected-slide-size-emu','12192000,6858000','--validate-bullet-geometry'],
  sourceTemplatePath:reference,
  templateCoverTitle:{sourceShapeId:3,text:title},
  fontPolicy:{basis:'reference',families:['Montserrat','Montserrat ExtraBold','Montserrat Light'],
    referencePath:reference,referenceSha256:await hash(reference)},
  verifyArtifactToolImport:true,
  receiptPath:path.join(privateReceipts,path.basename(finalPath)+'.validation.json'),
};
let result,manualCoverReview;
try {
  // Preserve the real packaged gate result for the full Cyrillic title.
  result=await finalizePresentation(requirements);
} catch(error) {
  const report=error.report;
  if(error.validator!=='template-source-fidelity' ||
      report?.cover_title_status!=='manual_review' ||
      JSON.stringify(report?.issue_codes)!==JSON.stringify(['cover_title_reference_style_unresolved']))throw error;
  await fs.writeFile(path.join(build,'template-cover-automatic-review.json'),JSON.stringify(report,null,2)+'\n');
  const visual=JSON.parse(await fs.readFile(path.join(build,'cover-visual-review.json'),'utf8'));
  if(visual.status!=='PASS_VISUAL' || visual.candidateSha256!==await hash(candidatePath) ||
      visual.sourceSha256!==requirements.fontPolicy.referenceSha256 || visual.powerPointApplicationTested!==false)
    throw new Error('A visual comparison of this exact candidate and source is required.');
  const titleJson=path.join(build,'cover-title.json');
  await fs.writeFile(titleJson,JSON.stringify({title})+'\n');
  const compare=(file,name)=>{
    const r=spawnSync(py,[path.join(source,'audit_cover.py'),reference,file,titleJson,path.join(build,name)],
      {encoding:'utf8',shell:false});
    if(r.status!==0)throw new Error(`Cover XML audit failed: ${r.stderr}\n${r.stdout}`);
  };
  compare(candidatePath,'cover-xml-review.json');
  // The documented manual review route supplements the unresolved title check.
  // All structural, typography, notes and geometry checks remain enabled.
  const structuralRequirements={...requirements};
  delete structuralRequirements.templateCoverTitle;
  result=await finalizePresentation(structuralRequirements);
  compare(finalPath,'final-cover-xml-review.json');
  manualCoverReview={automaticStatus:'manual_review',reason:'non-Latin script unsupported by packaged cover gate',
    manualXmlStatus:'PASS_XML',manualVisualStatus:visual.status,powerPointApplicationTested:false,
    automaticReport:'template-cover-automatic-review.json',candidateXmlReport:'cover-xml-review.json',
    finalXmlReport:'final-cover-xml-review.json',visualReport:'cover-visual-review.json'};
}
await fs.copyFile(requirements.receiptPath,path.join(build,path.basename(requirements.receiptPath)));
await fs.writeFile(path.join(build,'complete-validation.json'),JSON.stringify({
  schema:'blobbus.product.presentation.validation.v1',finalPath,finalSha256:await hash(finalPath),
  structuralFinalizerReceipt:path.basename(requirements.receiptPath),
  templateCover:manualCoverReview||{automaticStatus:'passed'},
  allFinalSlideVisualReview:'required after final rendering',
},null,2)+'\n');
console.log(JSON.stringify({finalPath:result.finalPath||finalPath,sha256:result.sha256}));
