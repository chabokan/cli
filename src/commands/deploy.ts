import { Flags } from "@oclif/core";
import * as ui from "../ui.js";
import Command from "../base.js";
import { addIgnorePatterns, isDebug, handleApiError, logErrorDetails } from "../helper.js";
import ProgressBar from "progress";
import FormData from "form-data";
import ignore from "ignore";
import { dirname } from "node:path";
import * as path from "node:path";
import * as os from "node:os";
import fs from "fs-extra";
import * as tar from 'tar'
import type {ChabokFile, ApiResponse} from "../types.js";

const MAX_SOURCE_SIZE = 100 * 1024 * 1024; // 100 MB

/** Renders a byte count the way a person would say it out loud. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[unit]}`;
}

export default class Deploy extends Command {
  static description = "upload the current project and deploy it to a service";

  static examples = [
    {
      description: 'Deploy the current directory, picking the service from a list',
      command: '<%= config.bin %> deploy',
    },
    {
      description: 'Deploy the current directory to a named service',
      command: '<%= config.bin %> deploy --service my-app',
    },
    {
      description: 'Deploy a project that lives somewhere else',
      command: '<%= config.bin %> deploy --path ./apps/api --service my-api',
    },
    {
      description: 'Pin the target service in the project, so plain `deploy` always works',
      command: 'echo \'{"service": "my-app"}\' > chabok.json && <%= config.bin %> deploy',
    },
    {
      description: 'See exactly which files are excluded from the upload',
      command: 'CHABOK_DEBUG=true <%= config.bin %> deploy -s my-app',
    },
  ];

  static flags = {
    ...Command.flags,
    path: Flags.string({
      char: "p",
      description: "project directory to upload (defaults to the current directory)",
    }),
    service: Flags.string({ char: "s", description: "name of the service to deploy to" }),
  };

  public async run(): Promise<void> {
    const { flags } = await this.parse(Deploy);
    const cli = this;
    await this.init_run();
    let selected_service = flags.service;
    const project_path = flags.path ? flags.path : process.cwd();
    const chabok_file = this.read_chabok_file(project_path);

    if (chabok_file.service) {
      selected_service = chabok_file.service;
    }

    if (!(await this.require_login())) {
      return;
    }

    selected_service = await this.select_service(
      selected_service,
      { has_deploy: "true", status: "on" },
      "Deploy",
    );
    if (!selected_service) {
      return;
    }

    try {
      const archive_path = await this.prepare_archive(project_path);
      const upload_response = await this.upload(
        archive_path,
        selected_service,
        cli,
        chabok_file
      );
      if (upload_response.success) {
        cli.log(ui.success(upload_response.message));
        cli.log(ui.hint(`Watch it come up with ${ui.cmd(`chabok service logs -s ${selected_service}`)}`));
      } else {
        cli.log(ui.error(upload_response.message));
      }
    } catch (error) {
      process.exitCode = 1;
      const errorInfo = handleApiError(error, 'Deployment failed. Check your project files and try again.', {
        endpoint: `services/${selected_service}/deploy/`,
        serviceName: selected_service,
        operation: 'Deploy'
      });
      cli.log(ui.error(errorInfo.message));
      logErrorDetails(errorInfo, cli);
    }
  }

  /**
   * Loads chabok.json from the project root. A missing file is normal; a
   * malformed one is reported rather than silently ignored, because deploying
   * with the wrong options is worse than not deploying.
   */
  read_chabok_file(project_path: string): ChabokFile {
    const chabokFilePath = path.join(project_path, "chabok.json");
    if (!fs.existsSync(chabokFilePath)) {
      return { service: "" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(chabokFilePath).toString("utf8"));
    } catch (error) {
      this.warn(`Ignoring chabok.json: it is not valid JSON. ${error instanceof Error ? error.message : ""}`);
      return { service: "" };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.warn("Ignoring chabok.json: expected a JSON object.");
      return { service: "" };
    }

    const chabok_file = parsed as ChabokFile;
    if (chabok_file.service !== undefined && typeof chabok_file.service !== "string") {
      this.warn('Ignoring "service" in chabok.json: expected a string.');
      delete chabok_file.service;
    }

    this.log(ui.info('Using settings from chabok.json'));
    return chabok_file;
  }

  async prepare_archive(project_path: string): Promise<string> {
    try {
      if (!fs.existsSync(project_path)) {
        throw new Error(`Project path does not exist: ${project_path}`);
      }

      if (!fs.statSync(project_path).isDirectory()) {
        throw new Error(`Project path is not a directory: ${project_path}`);
      }

      const defaultIgnores: string[] = [
        ".npm",
        ".git",
        ".idea",
        ".DS_Store",
        ".vscode",
        "__pycache__",
        ".next",
        ".nuxt",
        "*.*~",
        "node_modules",
        "bower_components",
        "venv",
        "/vendor",
        "*.log",
      ];
      const ignoreCache: Record<string, boolean> = {};
      const ignoreInstance = ignore({ ignorecase: false });
      ignoreInstance.add(defaultIgnores);
      const ignoreFN = (f: string): boolean => {
        const dir = dirname(f);
        if (!ignoreCache[dir]) {
          addIgnorePatterns(ignoreInstance, project_path, dir);
          ignoreCache[dir] = true;
        }
        if (!ignoreInstance.ignores(f)) {
          return true;
        }
        if (isDebug()) {
          console.log(`ignoring ${f}`);
        }
        return false;
      };
      const tmpDir = path.join(os.tmpdir(), "/chabok-cli");
      const archivePath = path.join(tmpDir, `${Date.now()}.tar.gz`);
      fs.ensureDirSync(tmpDir);

      const fileList: string[] = fs.readdirSync(project_path).filter(ignoreFN);
      
      if (fileList.length === 0) {
        throw new Error(`Nothing to upload from ${project_path} — the directory is empty, or every file in it is ignored. Check your .chabokignore, .dockerignore or .gitignore.`);
      }

      tar.c(
        {
          gzip: {
            level: 9,
          },
          sync: true,
          cwd: project_path,
          filter: ignoreFN,
          file: archivePath,
        },
        fileList
      );

      return archivePath;
    } catch (error) {
      if (error instanceof Error) {
        // eslint-disable-next-line unicorn/prefer-type-error -- this is an I/O failure, not a type check
        throw new Error(`Failed to prepare archive: ${error.message}`);
      }
      throw new Error('Failed to prepare archive: Unknown error');
    }
  }

  async upload(
    archive_path: string,
    selected_service: string,
    cli: Command,
    chabok_file: ChabokFile
  ): Promise<{success: boolean; message: string}> {
    const upload_response = {
      success: false,
      message: "some problem",
    };
    
    const body = new FormData();
    body.append("file", fs.createReadStream(archive_path));
    body.append("options", JSON.stringify(chabok_file));
    
    const stats = fs.statSync(archive_path);
    const sourceSize = stats.size;

    if (sourceSize > MAX_SOURCE_SIZE) {
      upload_response.message =
        `Your project is ${formatBytes(sourceSize)} compressed, over the ${formatBytes(MAX_SOURCE_SIZE)} limit. ` +
        `Add large files to .chabokignore and try again.`;
      return upload_response;
    }

    cli.log(ui.info(`Uploading ${ui.value(formatBytes(sourceSize))} to ${ui.value(selected_service)}`));
    const bar = new ProgressBar("  [:bar] :percent  :etas left", {
      total: sourceSize,
      width: 24,
      complete: "█",
      incomplete: "░",
      clear: true,
    });

    try {
      const response = await this.got
        .post(`services/${selected_service}/deploy/`, { body })
        .on("uploadProgress", (progress) => {
          bar.tick(progress.transferred - bar.curr);
        })
        .json<ApiResponse>();
        
      if (response.success) {
        upload_response.success = true;
        upload_response.message = `Deployed to ${ui.value(selected_service)}.`;
      } else {
        upload_response.message = `Deployment failed. ${String(response.message || "The server did not say why — try again.")}`;
        if (isDebug()) {
          cli.log(JSON.stringify(response, null, 2));
        }
      }
      return upload_response;
    } catch (error) {
      process.exitCode = 1;
      const errorInfo = handleApiError(error, 'Deployment failed. Please check your project files and network connection.', {
        endpoint: `services/${selected_service}/deploy/`,
        serviceName: selected_service,
        operation: 'Upload Deployment'
      });
      upload_response.message = errorInfo.message;
      logErrorDetails(errorInfo, cli);
      return upload_response;
    } finally {
      // cleanup
      fs.unlink(archive_path).catch(() => {
        // Ignore cleanup errors
      });
    }
  }
}
