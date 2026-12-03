import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {copy} from './content.mjs';
const source=import.meta.dirname;
const workspaceDir=path.resolve(source,'..');
const skill=process.env.PRESENTATIONS_SKILL_DIR || '/home/agent/.codex/skills/builtins/presentations';
const reference=process.env.BLOBBUS_SLIDE_REFERENCE || path.join(source,'reference.pptx');
const candidatePath=process.env.BLOBBUS_SLIDE_CANDIDATE || path.join(workspaceDir,'build/blobbus-main-candidate.pptx');
const finalPath=process.env.BLOBBUS_SLIDE_OUTPUT || path.join(workspaceDir,'output/BlobBus_Coursework_Presentation.pptx');
const py=process.env.CODEX_PRIMARY_RUNTIME_PYTHON;
if(!py) throw new Error('CODEX_PRIMARY_RUNTIME_PYTHON is required.');
const {finalizePresentation}=await import(pathToFileURL(path.join(skill,'container_tools/artifact_tool_utils.mjs')).href);
await fs.mkdir(path.dirname(finalPath),{recursive:true});
const requirements={
  workspaceDir,candidatePath,finalPath,pythonExecutable:py,
  explicitTotalSlideCount:11,
  requiredNativeTableOwnerSlides:[3,10],
  requiredNativeChartOwnerSlides:[9],
  materializeLiteralChartWorkbooks:true,
  chartSources:{'ppt/slides/charts/chart1.xml':'Source: infra/evidence/main-integration-2026-12-02/checks.json, measuredDiscoveryRows.before=4652 and after=376; limit=4096. Supplied local PostgreSQL 17.12 observation dated 2026-12-02: new producer-discovery context with 4096 streams. Unit: rows/tuples examined per query. Not latency, throughput or monetary savings. New snapshot workbook; no source spreadsheet or original HTR series is retained.'},
  integrityValidatorPath:path.join(skill,'container_tools/inspect_presentation_package_integrity.py'),
  layoutValidatorPath:path.join(skill,'container_tools/inspect_presentation_layout_geometry.py'),
  layoutArgs:['--expected-slide-size-emu','12192000,6858000','--validate-bullet-geometry',
    '--require-native-table-slide','3','--require-native-table-slide','10'],
  // The user explicitly requested the complete original template's styling.
  // Every original slide is retained, so all eleven are source references.
  sourceTemplatePath:reference,
  requiredTemplateReferenceSlides:[1,2,3,4,5,6,7,8,9,10,11],
  minimumTemplateCoverageRatio:1,
  requireExactTemplateDimensions:true,
  templateCoverTitle:{sourceShapeId:3,text:copy[1]['TextBox 2']},
  fontPolicy:{basis:'reference',families:['Montserrat','Montserrat ExtraBold','Montserrat Light'],
    referencePath:reference,referenceSha256:createHash('sha256').update(await fs.readFile(reference)).digest('hex')},
  verifyArtifactToolImport:true,
  receiptPath:process.env.BLOBBUS_SLIDE_RECEIPT || path.join(workspaceDir,'build',path.basename(finalPath)+'.validation.json'),
};
let result;
let manualCoverReview;
try {
  // Always attempt the unmodified packaged check with the complete Cyrillic
  // title. Preserve its actual result instead of claiming an automatic pass.
  result=await finalizePresentation(requirements);
} catch (error) {
  const report=error.report;
  if(error.validator!=='template-source-fidelity' ||
      report?.cover_title_status!=='manual_review' ||
      JSON.stringify(report?.issue_codes)!==JSON.stringify(['cover_title_reference_style_unresolved']) ||
      report?.coverage_ratio!==1 || report?.dimensions_match!==true) throw error;
  await fs.writeFile(path.join(workspaceDir,'build/template-cover-automatic-review.json'),JSON.stringify(report,null,2)+'\n');
  const candidateSha256=createHash('sha256').update(await fs.readFile(candidatePath)).digest('hex');
  const visual=JSON.parse(await fs.readFile(path.join(workspaceDir,'build/cover-visual-review.json'),'utf8'));
  if(visual.status!=='PASS_VISUAL' || visual.candidateSha256!==candidateSha256 ||
      visual.sourceSha256!==requirements.fontPolicy.referenceSha256 || visual.powerPointApplicationTested!==false) {
    throw new Error('The Cyrillic manual route requires a visual review of this exact candidate and source.');
  }
  const titleJson=path.join(workspaceDir,'build/cover-title.json');
  const xmlReceipt=path.join(workspaceDir,'build/cover-xml-review.json');
  await fs.writeFile(titleJson,JSON.stringify({title:copy[1]['TextBox 2']})+'\n');
  const checked=spawnSync(py,[path.join(source,'audit_cover.py'),reference,candidatePath,titleJson,xmlReceipt],
    {encoding:'utf8',shell:false});
  if(checked.status!==0) throw new Error(`Manual-route cover comparison failed: ${checked.stderr}\n${checked.stdout}`);
  // references/finalization.md explicitly calls for manual inspection when
  // this style cannot be resolved. Native PowerPoint is unavailable here.
  // Exact OOXML comparison and source/output rendering, plus an independent
  // reviewer, are documented; the unsupported automated result is retained.
  // No validator, source template, typography or title content is altered.
  const structuralRequirements={...requirements};
  delete structuralRequirements.templateCoverTitle;
  result=await finalizePresentation(structuralRequirements);
  const finalXmlReceipt=path.join(workspaceDir,'build/final-cover-xml-review.json');
  const finalChecked=spawnSync(py,[path.join(source,'audit_cover.py'),reference,finalPath,titleJson,finalXmlReceipt],
    {encoding:'utf8',shell:false});
  if(finalChecked.status!==0) throw new Error(`Published cover differs: ${finalChecked.stderr}\n${finalChecked.stdout}`);
  manualCoverReview={automaticStatus:'manual_review',reason:'non-Latin script unsupported by packaged cover gate',
    manualXmlStatus:'PASS_XML',manualVisualStatus:visual.status,powerPointApplicationTested:false,
    automaticReport:'template-cover-automatic-review.json',candidateXmlReport:'cover-xml-review.json',
    finalXmlReport:'final-cover-xml-review.json',visualReport:'cover-visual-review.json'};
}
await fs.writeFile(path.join(workspaceDir,'build/complete-validation.json'),JSON.stringify({
  schema:'blobbus.presentation.validation.v1',finalPath,
  finalSha256:createHash('sha256').update(await fs.readFile(finalPath)).digest('hex'),
  structuralFinalizerReceipt:path.basename(requirements.receiptPath),
  templateCover:manualCoverReview||{automaticStatus:'passed'},
  allFinalSlideVisualReview:'required after final rendering',
},null,2)+'\n');
console.log(JSON.stringify({finalPath:result.finalPath||finalPath,sha256:result.sha256}));
