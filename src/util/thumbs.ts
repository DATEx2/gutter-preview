
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { getConfiguredProperty } from './configuration';

interface ThumbsJson {
    [key: string]: {
        thumbs: {
            [imagePath: string]: {
                resolution: string;
                refs: string[];
            } | string; // Handle possible string format if any (though schema shows object)
        };
        slug: string;
    };
}

let thumbsCache: { [path: string]: { mtime: number; data: ThumbsJson } } = {};

export async function getThumbsData(document: vscode.TextDocument): Promise<ThumbsJson | undefined> {
    const thumbsPathConfig = getConfiguredProperty(document, 'thumbsPath', 'thumbs.json');

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!workspaceFolder) {
        return undefined;
    }

    let thumbsPath = thumbsPathConfig;
    if (!path.isAbsolute(thumbsPath)) {
        // Try finding it using glob if it contains wildcards? No, assume relative path.
        // But user provided d:\DATEx2.bike\GitHub\bikeRAW\Thumbnails\thumbs.json
        // which might be outside the workspace or deeply nested.
        // If the user sets 'thumbs.json', we look in workspace root.

        // If the user's workspace is ww3, and thumbs is in bikeRAW, they might need to use absolute path or relative ../

        thumbsPath = path.join(workspaceFolder.uri.fsPath, thumbsPathConfig);
    }

    if (!fs.existsSync(thumbsPath)) {
        // Fallback for user environment
        const fallbackPath = 'd:/DATEx2.bike/GitHub/bikeRAW/Thumbnails/thumbs.json';
        if (fs.existsSync(fallbackPath)) {
            thumbsPath = fallbackPath;
        } else {
            return undefined;
        }
    }

    try {
        const stats = fs.statSync(thumbsPath);
        const cached = thumbsCache[thumbsPath];
        if (cached && cached.mtime === stats.mtimeMs) {
            return cached.data;
        }

        const content = fs.readFileSync(thumbsPath, 'utf-8');
        const data = JSON.parse(content);
        thumbsCache[thumbsPath] = { mtime: stats.mtimeMs, data };
        return data;
    } catch (e) {
        console.warn('Failed to parse thumbs.json at ' + thumbsPath, e);
        return undefined;
    }
}

export function findImageInThumbs(thumbsData: ThumbsJson, imagePath: string): { resolution: string; refs: string[] } | undefined {
    const normalizedImage = imagePath.replace(/\\/g, '/');

    for (const prodKey in thumbsData) {
        const prod = thumbsData[prodKey];
        if (prod.thumbs) {
            for (const thumbKey in prod.thumbs) {
                // thumbKey example: "thumbs/BCx3-220VAC-EU-after.webp"
                // normalizedImage example: "d:/work/DATEx2.bike/ww3/thumbs/BCx3-220VAC-EU-after.webp"

                // We check if the imagePath ends with the thumbKey.
                // This is a heuristic.
                if (normalizedImage.endsWith(thumbKey)) {
                    const info = prod.thumbs[thumbKey];
                    if (typeof info === 'string') {
                        return { resolution: info, refs: [] };
                    }
                    return info;
                }
            }
        }
    }
    return undefined;
}
