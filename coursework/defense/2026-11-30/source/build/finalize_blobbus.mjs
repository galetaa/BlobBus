import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const workspaceDir=path.resolve(import.meta.dirname,'..');
const SKILL_DIR=process.env.PRESENTATIONS_SKILL_DIR||'/home/agent/.codex/skills/builtins/presentations';
const bundledReference=path.join(workspaceDir,'reference.pptx');
const reference=process.env.BLOBBUS_SLIDE_REFERENCE||await fs.access(bundledReference).then(()=>bundledReference).catch(()=>'/workspace/scratch/988189d51dc5/upload/prez.pptx');
const candidatePath=process.env.BLOBBUS_SLIDE_CANDIDATE||path.join(workspaceDir,'build','blobbus-candidate.pptx');
const finalPath=process.env.BLOBBUS_SLIDE_OUTPUT||path.join(workspaceDir,'output','BlobBus_coursework_presentation.pptx');
const RUNTIME_PYTHON=process.env.CODEX_PRIMARY_RUNTIME_PYTHON;
if(!RUNTIME_PYTHON) throw new Error('CODEX_PRIMARY_RUNTIME_PYTHON must point to the bundled runtime.');
const {finalizePresentation}=await import(pathToFileURL(path.join(SKILL_DIR,'container_tools','artifact_tool_utils.mjs')).href);
await fs.mkdir(path.dirname(finalPath),{recursive:true});
const result=await finalizePresentation({
  explicitTotalSlideCount:11,
  requiredNativeTableOwnerSlides:[3,10],
  requiredNativeChartOwnerSlides:[9],
  // New BlobBus values intentionally replace the unrelated HTR source series.
  // This creates a new embedded data workbook, not claimed source lineage.
  materializeLiteralChartWorkbooks:true,
  workspaceDir,candidatePath,finalPath,
  pythonExecutable:RUNTIME_PYTHON,
  integrityValidatorPath:path.join(SKILL_DIR,'container_tools','inspect_presentation_package_integrity.py'),
  layoutValidatorPath:path.join(SKILL_DIR,'container_tools','inspect_presentation_layout_geometry.py'),
  layoutArgs:['--expected-slide-size-emu','12192000,6858000','--validate-bullet-geometry','--validate-heading-fit','--require-native-table-slide','3','--require-native-table-slide','10'],
  fontPolicy:{basis:'reference',families:['Montserrat','Montserrat ExtraBold','Montserrat Light'],referencePath:reference,referenceSha256:createHash('sha256').update(await fs.readFile(reference)).digest('hex')},
  verifyArtifactToolImport:true,
  receiptPath:path.join(workspaceDir,'build',path.basename(finalPath)+'.validation.json'),
});
console.log(JSON.stringify({finalPath:result.finalPath||finalPath,sha256:result.sha256}));
