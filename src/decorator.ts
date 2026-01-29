import * as util from 'util';
import * as vscode from 'vscode';
import * as path from 'path';
import slash from 'slash';
import { imageSize } from 'image-size';

import { findEditorsForDocument, clearEditorDecorations } from './util/editorutil';
import { getFilesize, isLocalFile, isUrlEncodedFile } from './util/fileutil';

import { ImageInfoResponse, ImageInfo } from './common/protocol';
import { LanguageClient } from 'vscode-languageclient/node';
import { getConfiguredProperty } from './util/configuration';

interface Decoration {
    textEditorDecorationType: vscode.TextEditorDecorationType;
    decorations: vscode.DecorationOptions[];
    originalImagePath: string;
    imagePath: string;
}
interface ScanResult {
    decorations: Decoration[];
    token: vscode.CancellationTokenSource;
}
export function imageDecorator(
    decoratorProvider: (
        document: vscode.TextDocument,
        visibleLines: number[],
        token: vscode.CancellationToken,
    ) => Promise<ImageInfoResponse>,
    context: vscode.ExtensionContext,
    client: LanguageClient,
) {
    const [major, minor] = vscode.version.split('.').map((v) => parseInt(v));

    let scanResults: { [uri: string]: ScanResult } = {};

    let throttleIds = {};
    let throttledScan = (document: vscode.TextDocument, timeout: number = 500) => {
        if (document && document.uri) {
            const lookupKey = document.uri.toString();
            if (throttleIds[lookupKey]) clearTimeout(throttleIds[lookupKey]);
            throttleIds[lookupKey] = setTimeout(() => {
                scan(document);
                delete throttleIds[lookupKey];
            }, timeout);
        }
    };

    const decorate = (
        showImagePreviewOnGutter: boolean,
        editor: vscode.TextEditor,
        imageInfo: ImageInfo,
        lastScanResult: Decoration[],
    ) => {
        let decorations: vscode.DecorationOptions[] = [];

        const uri = imageInfo.imagePath.startsWith('data:')
            ? vscode.Uri.parse(imageInfo.imagePath)
            : vscode.Uri.file(slash(imageInfo.imagePath));

        const underlineEnabled = getConfiguredProperty(
            editor && editor.document ? editor.document : undefined,
            'showUnderline',
            true,
        );

        var range = client.protocol2CodeConverter.asRange(imageInfo.range);
        decorations.push({
            range: range,
            hoverMessage: '',
        });

        let decorationRenderOptions: vscode.DecorationRenderOptions = {
            gutterIconPath: uri,
            gutterIconSize: 'contain',
            textDecoration: underlineEnabled ? 'underline' : 'none',
        };
        let textEditorDecorationType: vscode.TextEditorDecorationType =
            vscode.window.createTextEditorDecorationType(decorationRenderOptions);
        lastScanResult.push({
            textEditorDecorationType,
            decorations,
            originalImagePath: imageInfo.originalImagePath,
            imagePath: imageInfo.imagePath,
        });
        const toSingleLineDecorationOption = (source: vscode.DecorationOptions): vscode.DecorationOptions => {
            return {
                hoverMessage: source.hoverMessage,
                range: new vscode.Range(source.range.start, source.range.start),
                renderOptions: source.renderOptions,
            };
        };
        if (showImagePreviewOnGutter && editor) {
            editor.setDecorations(
                textEditorDecorationType,
                decorations.map((p) => toSingleLineDecorationOption(p)),
            );
        }
    };

    let hoverProvider = {
        async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover> {
            let showHover = getConfiguredProperty(document, 'showImagePreviewOnHover', true);
            if (!showHover) return undefined;

            let maxHeight = getConfiguredProperty(document, 'imagePreviewMaxHeight', -1);
            let maxWidth = getConfiguredProperty(document, 'imagePreviewMaxWidth', -1);
            let result: vscode.Hover | undefined = undefined;

            if (major > 1 || (major == 1 && minor > 7)) {
                const documentDecorators = getDocumentDecorators(document);
                const matchingDecoratorAndItem = documentDecorators.decorations
                    .map((item) => {
                        return {
                            item: item,
                            decoration: item.decorations.find((dec) => dec.range.contains(position)),
                        };
                    })
                    .find((pair) => pair.decoration != null);

                if (matchingDecoratorAndItem && matchingDecoratorAndItem.decoration) {
                    const item = matchingDecoratorAndItem.item;

                    // Fetch thumbs data
                    let thumbsInfo: { resolution: string; refs: string[] } | undefined;
                    try {
                        const { getThumbsData, findImageInThumbs } = require('./util/thumbs');
                        const thumbsData = await getThumbsData(document);
                        if (thumbsData) {
                            thumbsInfo = findImageInThumbs(thumbsData, item.originalImagePath);
                        }
                    } catch (e) {
                        console.error('Error fetching thumbs data', e);
                    }

                    let formatPreview = (
                        imagePath: string,
                        options?: {
                            hasOpenFileCommand?: boolean;
                            dimensions?: { height: number; width: number };
                            size?: string;
                            thumbsInfo?: { resolution: string; refs: string[] };
                        },
                    ) => {
                        const { hasOpenFileCommand = true, dimensions, size, thumbsInfo } = options || {};
                        let result = '';

                        if (isLocalFile(imagePath) && !isUrlEncodedFile(imagePath)) {
                            imagePath = vscode.Uri.file(imagePath).toString();
                        }

                        // First Line: Resolution (from thumbs if avail) and Size
                        // Format: **Resolution (Size)**
                        let resolutionStr = '';
                        if (thumbsInfo && thumbsInfo.resolution) {
                            resolutionStr = thumbsInfo.resolution;
                        } else if (dimensions?.height && dimensions?.width) {
                            resolutionStr = `${dimensions.width}x${dimensions.height}`;
                        }

                        let statsParts = [];
                        if (resolutionStr) {
                            statsParts.push(resolutionStr);
                        }
                        if (size) {
                            statsParts.push(`(${size})`); // Size is inside parens? User said "bold file size". 
                            // Example prompt: "image resolution from the thumbs file (bold file size)"
                            // Maybe: 1080 (**69.82 KB**) ? Or **1080 (69.82 KB)** ?
                            // Prompt says: "bold file size" inside parenthesis? 
                            // Let's do: **Resolution (Size)** to be safe and bold everything. 
                            // Or: Resolution **(Size)**
                            // Let's stick to **Resolution (Size)** as it looks cleaner, or **Resolution** **(Size)**
                        }

                        if (statsParts.length > 0) {
                            result += `**${statsParts.join(' ')}**`;
                        }

                        // Add Reveal | Explore links on the SAME line if that matches "first line must have..." 
                        // User: "the first line must have the image resolution from the thumbs file (bold file size) Revea | Explore"
                        if (hasOpenFileCommand && isLocalFile(item.originalImagePath)) {
                            if (result.length > 0) result += ' ';
                            const uri = vscode.Uri.file(item.originalImagePath);
                            const args = [uri];
                            const openFileCommandUrl = vscode.Uri.parse(
                                `command:revealInExplorer?${encodeURIComponent(JSON.stringify(args))}`,
                            );
                            const browseFileCommandUrl = vscode.Uri.parse(
                                `command:revealFileInOS?${encodeURIComponent(JSON.stringify(args))}`,
                            );
                            result += `[Reveal](${openFileCommandUrl} "Reveal in Side Bar") | [Explore](${browseFileCommandUrl} "Open Containing Folder")`;
                        }

                        result += '  \r\n'; // New line after stats line

                        // Refs (products)
                        if (thumbsInfo && thumbsInfo.refs && thumbsInfo.refs.length > 0) {
                            thumbsInfo.refs.forEach(ref => {
                                // ref example: "db/products/.../foo.js@6:23"
                                let filePath = ref;
                                let line = 0;
                                let col = 0;
                                if (ref.includes('@')) {
                                    const parts = ref.split('@');
                                    filePath = parts[0];
                                    const coords = parts[1].split(':');
                                    line = parseInt(coords[0]) || 0;
                                    col = parseInt(coords[1]) || 0;
                                }

                                const fileName = path.basename(filePath);
                                const label = fileName.replace(/\.[^/.]+$/, ""); // remove extension (last dot) .js

                                // Calculate absolute path. 
                                // We assume ref is relative to workspace root.
                                const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
                                if (workspaceFolder) {
                                    const absPath = path.join(workspaceFolder.uri.fsPath, filePath);
                                    const fileUri = vscode.Uri.file(absPath);

                                    // We want to open at specific line/col if possible.
                                    // vscode.open accepts a uri. To select a range, we might need 'vscode.open' with options?
                                    // Actually, 'vscode.open' command takes [uri, options?].
                                    // But we can't easily pass 'selection' in markdown link 'command:'.
                                    // Alternative: Use a custom command that handles opening at location.
                                    // Or just open the file. User said "clicking on it must actually work".
                                    // Let's try standard vscode.open command first.
                                    const args = [fileUri]; // Just the URI

                                    // If we want to support line numbers, we might need a custom command or fragment #L
                                    // VS Code supports file:///path/to/file.js#L10
                                    // So let's construct uri with fragment.
                                    const uriWithFragment = fileUri.with({ fragment: `L${line}` });

                                    const commandUrl = `command:vscode.open?${encodeURIComponent(JSON.stringify([uriWithFragment]))}`;

                                    result += `[${label}](${commandUrl} "${filePath}")  \r\n`;
                                } else {
                                    // Fallback if no workspace
                                    result += `${label}  \r\n`;
                                }
                            });
                        }

                        // Filename
                        if (item.originalImagePath) {
                            // Only show if we haven't shown it via refs? 
                            // Previously it was showing filename. User asked for "product file names...".
                            // Maybe we keep the image filename too? 
                            // "Underneath the image preview, displaying the filename..." (from previous conversation summary, maybe still wanted).
                            // But user Request in THIS turn is specific about layout.
                            // "Then the prodcuct file names...".
                            // It doesn't explicitly say "Remove image filename". 
                            // I will leave the image filename at the bottom if existing logic had it, 
                            // OR merge it.
                            // Existing logic:
                            /*
                            if (item.originalImagePath) {
                                const filename = item.originalImagePath.split(/[\\/]/).pop();
                                if (filename) {
                                    result += `  \r\n${filename}`;
                                }
                            }
                            */
                            // Use existing logic for image filename at bottom? 
                            // For now, let's keep the image preview logic below.
                        }

                        result += `\r\n`;

                        let maxSizeConfig = '';
                        // Ensure configs are numbers
                        const safeMaxWidth = Number(maxWidth);
                        const safeMaxHeight = Number(maxHeight);

                        if (dimensions && dimensions.width > 0 && dimensions.height > 0 && safeMaxWidth > 0 && safeMaxHeight > 0) {
                            const widthRatio = safeMaxWidth / dimensions.width;
                            const heightRatio = safeMaxHeight / dimensions.height;
                            const scale = Math.min(widthRatio, heightRatio);

                            if (scale === widthRatio) {
                                maxSizeConfig = `|width=${safeMaxWidth}`;
                            } else {
                                maxSizeConfig = `|height=${safeMaxHeight}`;
                            }
                        } else {
                            if (safeMaxWidth > 0) {
                                maxSizeConfig = `|width=${safeMaxWidth}`;
                            } else if (safeMaxHeight > 0) {
                                maxSizeConfig = `|height=${safeMaxHeight}`;
                            }
                        }

                        // Wrap image in a link to our open command
                        const args = encodeURIComponent(JSON.stringify([item.originalImagePath]));
                        const openCommand = `command:gutterpreview.openInSystem?${args}`;

                        result += `[![Image Preview](${imagePath}${maxSizeConfig})](${openCommand} "Open in System Default Viewer")`;

                        // Add image filename at the bottom as per previous behavior/context, 
                        // unless user wants it replaced by product filenames. 
                        // User said: "Then the prodcuct file names must be without .js one per row"
                        // It seems product names are important.
                        // I'll add image filename at the very end just in case.
                        if (item.originalImagePath) {
                            const filename = path.basename(item.originalImagePath);
                            result += `  \r\n${filename}`;
                        }

                        const contents = new vscode.MarkdownString(result);
                        contents.isTrusted = true;

                        return new vscode.Hover(contents, matchingDecoratorAndItem.decoration.range);
                    };

                    try {
                        let dimensions: { width: number; height: number } | undefined;
                        let size: string | undefined;

                        if (!isUrlEncodedFile(item.originalImagePath)) {
                            // We can run these in parallel
                            try {
                                dimensions = await util.promisify(imageSize)(item.imagePath);
                            } catch (e) { }
                            try {
                                size = await getFilesize(item.imagePath);
                            } catch (e) { }
                        }

                        return formatPreview(item.imagePath, {
                            dimensions,
                            size,
                            thumbsInfo
                        });

                    } catch (error) {
                        return formatPreview(item.imagePath);
                    }
                }
            }

            return result;
        },
    };

    const refreshAllVisibleEditors = () => {
        vscode.window.visibleTextEditors
            .map((p) => p.document)
            .filter((p) => p != null)
            .forEach((doc) => throttledScan(doc));
    };

    const getDocumentDecorators = (document: vscode.TextDocument): ScanResult => {
        const scanResult = scanResults[document.uri.toString()] || {
            decorations: [],
            token: new vscode.CancellationTokenSource(),
        };
        scanResults[document.uri.toString()] = scanResult;
        return scanResult;
    };
    const scan = (document: vscode.TextDocument) => {
        const editors = findEditorsForDocument(document);
        if (editors.length > 0) {
            const showImagePreviewOnGutter = getConfiguredProperty(document, 'showImagePreviewOnGutter', true);
            const visibleLines = [];
            for (const editor of editors) {
                for (const range of editor.visibleRanges) {
                    let lineIndex = range.start.line;
                    while (lineIndex <= range.end.line) {
                        visibleLines.push(lineIndex);
                        lineIndex++;
                    }
                }
            }
            const scanResult = getDocumentDecorators(document);
            scanResult.token.cancel();
            scanResult.token = new vscode.CancellationTokenSource();

            decoratorProvider(document, visibleLines, scanResult.token.token)
                .then((symbolResponse) => {
                    const scanResult = getDocumentDecorators(document);
                    clearEditorDecorations(
                        document,
                        scanResult.decorations.map((p) => p.textEditorDecorationType),
                    );
                    scanResult.decorations.length = 0;

                    symbolResponse.images.forEach((p) => {
                        editors.forEach((editor) =>
                            decorate(showImagePreviewOnGutter, editor, p, scanResult.decorations),
                        );
                    });
                })
                .catch((e) => {
                    console.error(e);
                });
        }
    };

    context.subscriptions.push(vscode.languages.registerHoverProvider(['*'], hoverProvider));

    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((e) => {
            if (e) {
                throttledScan(e.document);
            }
        }),
    );
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor((e) => {
            if (e) {
                throttledScan(e.document);
            }
        }),
    );
    context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            refreshAllVisibleEditors();
        }),
    );
    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
            if (event && event.textEditor && event.textEditor.document) {
                const document = event.textEditor.document;
                throttledScan(document, 50);
            }
        }),
    );
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument((e) => {
            if (e) {
                throttledScan(e);
            }
        }),
    );

    refreshAllVisibleEditors();
}
