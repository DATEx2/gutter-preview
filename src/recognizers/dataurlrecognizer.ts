import { ImagePathRecognizer, UrlMatch } from './recognizer';

const collectMatchesForPattern = (pattern: RegExp, lineIndex: number, line: string): UrlMatch[] => {
    let match: RegExpExecArray;

    let escapeURIContent = (content: string) => {
        if (content.indexOf(' ') > 0 || content.indexOf('"') > 0 || content.indexOf("'") > 0) {
            return (
                content.substring(0, content.indexOf(',') + 1) +
                encodeURIComponent(content.substring(content.indexOf(',') + 1))
            );
        } else {
            return content;
        }
    };

    const result = [];
    while ((match = pattern.exec(line))) {
        if (match.length > 1) {
            const imagePath = match[1];
            result.push({
                url: escapeURIContent(imagePath),
                lineIndex,
                start: match.index,
                end: match.index + imagePath.length,
            });
        }
    }
    return result;
};

export const dataUrlRecognizer: ImagePathRecognizer = {
    recognize: (lineIndex: number, line: string): UrlMatch[] => {
        let results: UrlMatch[] = [];

        const collect = (pattern: RegExp, offset: number) => {
            const matches = collectMatchesForPattern(pattern, lineIndex, line);
            return matches.map((p) => ({
                ...p,
                start: p.start + offset,
                end: p.end + offset,
            }));
        };

        results.push(...collect(/url\(\'(data:image.*)\'\)/gim, 5));
        results.push(...collect(/url\(\"(data:image.*)\"\)/gim, 5));
        results.push(...collect(/url\((data:image[^)]*)\)/gim, 4));

        if (results.length == 0) {
            results.push(...collect(/\'(data:image[^']*)\'/gim, 1));
            results.push(...collect(/\"(data:image[^"]*)\"/gim, 1));
            results.push(...collect(/\`(data:image[^`]*)\`/gim, 1));
        }

        return results;
    },
};
