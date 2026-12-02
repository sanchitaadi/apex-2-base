
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";

const BUCKET = "academic-resources";
const UPLOAD_PREFIX = "/wp-content/uploads/";
const LEGACY_SUPABASE_HOST = "gkuuvmfuilrbvlwzburj.supabase.co";

function getSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    throw new Error("Missing server-side Supabase configuration.");
  }

  return createClient(url, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function isValidPath(year: string, month: string, filename: string) {
  return (
    /^\d{4}$/.test(year) &&
    /^(0[1-9]|1[0-2])$/.test(month) &&
    filename.toLowerCase().endsWith(".pdf") &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    filename !== "." &&
    filename !== ".."
  );
}

function getLegacyUrlCandidates(
  year: string,
  month: string,
  filename: string
) {
  const encodedFilename = encodeURIComponent(filename);
  const path = `${UPLOAD_PREFIX}${year}/${month}/${encodedFilename}`;

  return [
    `https://apexpublicschool.in${path}`,
    `https://www.apexpublicschool.in${path}`,
  ];
}

function getValidatedStorageUrl(storageUrl: string): URL | null {
  const configuredUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

  if (!configuredUrl) {
    return null;
  }

  try {
    const configuredSupabaseUrl = new URL(configuredUrl);
    const parsedStorageUrl = new URL(storageUrl);

    const allowedHosts = new Set([
      LEGACY_SUPABASE_HOST,
      configuredSupabaseUrl.hostname,
    ]);

    if (
      parsedStorageUrl.protocol !== "https:" ||
      !allowedHosts.has(parsedStorageUrl.hostname) ||
      parsedStorageUrl.username ||
      parsedStorageUrl.password ||
      !parsedStorageUrl.pathname.startsWith(
        `/storage/v1/object/public/${BUCKET}/`
      )
    ) {
      return null;
    }

    parsedStorageUrl.protocol = configuredSupabaseUrl.protocol;
    parsedStorageUrl.host = configuredSupabaseUrl.host;

    return parsedStorageUrl;
  } catch {
    return null;
  }
}

export async function GET(
  _request: NextRequest,
  {
    params,
  }: {
    params: Promise<{
      year: string;
      month: string;
      filename: string;
    }>;
  }
) {
  try {
    const { year, month, filename } = await params;

    if (!isValidPath(year, month, filename)) {
      return new NextResponse("Not Found", { status: 404 });
    }

    const supabase = getSupabaseAdmin();
    const legacyUrls = getLegacyUrlCandidates(year, month, filename);

    const { data: document, error } = await supabase
      .from("mandatory_public_disclosures")
      .select("document_url, storage_url")
      .in("document_url", legacyUrls)
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error("Legacy PDF database lookup failed:", error.message);

      return new NextResponse("Could not look up PDF", {
        status: 500,
      });
    }

    if (!document) {
      return new NextResponse("PDF not found", { status: 404 });
    }

    const storageUrl =
      document.storage_url ||
      (document.document_url?.includes("/storage/v1/object/public/")
        ? document.document_url
        : null);

    if (!storageUrl) {
      return new NextResponse("PDF storage location not found", {
        status: 404,
      });
    }

    const parsedStorageUrl = getValidatedStorageUrl(storageUrl);

    if (!parsedStorageUrl) {
      return new NextResponse("Invalid PDF storage URL", {
        status: 500,
      });
    }

    const pdfResponse = await fetch(parsedStorageUrl.toString());

    if (!pdfResponse.ok) {
      console.error(
        "Supabase PDF fetch failed:",
        pdfResponse.status,
        parsedStorageUrl.pathname
      );

      return new NextResponse("PDF could not be loaded", {
        status: 502,
      });
    }

    const contentType = pdfResponse.headers.get("content-type");

    if (
      contentType &&
      !contentType.toLowerCase().includes("application/pdf") &&
      !contentType.toLowerCase().includes("application/octet-stream")
    ) {
      return new NextResponse("Stored file is not a PDF", {
        status: 415,
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${filename.replace(/["\\]/g, "_")}"`,
      "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable",
      "CDN-Cache-Control": "public, max-age=31536000",
      "Vercel-CDN-Cache-Control": "public, max-age=31536000",
      "X-Content-Type-Options": "nosniff",
    };
    const contentLength = pdfResponse.headers.get("content-length");
    if (contentLength) {
      headers["Content-Length"] = contentLength;
    }

    return new NextResponse(pdfResponse.body, {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error("Legacy PDF route error:", error);

    return new NextResponse("PDF service error", {
      status: 500,
    });
  }
}
