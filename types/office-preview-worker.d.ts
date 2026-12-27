/** Narrow projection of the vendored SheetJS build. Metadata keys and A1 cells have different shapes. */
type OfficeSheet = {
    '!ref'?: string;
    '!fullref'?: string;
} & Partial<Record<`${Uppercase<string>}${number}`, {
    w?: string;
    v?: string | number | boolean | Date;
}>>;
interface PreviewWorkbook {
    SheetNames: string[];
    Sheets: Record<string, OfficeSheet>;
}
interface OfficeSheetOptions {
    type: "array";
    cellFormula: boolean;
    cellHTML: boolean;
    bookVBA: boolean;
    bookDeps: boolean;
    sheetRows: number;
    sheets: number[];
}
/** Only these names exist in the isolated classic Office worker; the page never receives parser objects. */
interface OfficePreviewWorker {
    importScripts(...urls: string[]): void;
    FileReaderSync: new () => {
        readAsDataURL(blob: Blob): string;
    };
    XLSX: {
        read(bytes: Uint8Array, options: OfficeSheetOptions): PreviewWorkbook;
        parse_zip(archive: {
            files: Record<string, {
                name: string;
                type: number;
                content: Uint8Array;
            }>;
        }, options: OfficeSheetOptions): PreviewWorkbook;
        utils: {
            decode_range(ref: string): {
                s: {
                    r: number;
                    c: number;
                };
                e: {
                    r: number;
                    c: number;
                };
            };
            encode_cell(pos: {
                r: number;
                c: number;
            }): `${Uppercase<string>}${number}`;
        };
    };
}
