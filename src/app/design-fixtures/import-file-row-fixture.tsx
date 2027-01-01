"use client";

import { ImportFileRow } from "@cinatra-ai/agents/import-form";
import {
  Dropzone,
  DropzoneFileList,
  useDropzone,
  type FileStatus,
} from "@/components/ui/dropzone";

import { PrimitiveRow } from "./primitive-row";

const EXAMPLE_NAME = "example-agent-1.0.0.zip";

// A finished read: the progress bar stands full, so the picture never moves.
const EXAMPLE_FILE: FileStatus<null, string> = {
  id: "example-file",
  fileName: EXAMPLE_NAME,
  file: new File([new Uint8Array(2048)], EXAMPLE_NAME, { type: "application/zip" }),
  tries: 1,
  status: "success",
  result: null,
};

/**
 * The row of a chosen file in the import form. A capture cannot choose a file,
 * so the row is drawn here, at /design-fixtures#import-file-row.
 */
export function ImportFileRowFixture() {
  const dropzone = useDropzone<null>({
    onDropFile: async () => ({ status: "success", result: null }),
  });

  return (
    <div id="import-file-row" data-fixture="import-file-row">
      <PrimitiveRow
        name="Import file row"
        spec="ImportFileRow"
        conformance="The row of a chosen file in the extension import form, after the file is read."
      >
        <Dropzone {...dropzone}>
          <DropzoneFileList className="w-full max-w-[640px]">
            <ImportFileRow file={EXAMPLE_FILE} />
          </DropzoneFileList>
        </Dropzone>
      </PrimitiveRow>
    </div>
  );
}
