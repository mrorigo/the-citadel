export function slugify(input: string, maxLen = 48, fallback = "entry"): string {
	return (
		input
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, maxLen) || fallback
	);
}
