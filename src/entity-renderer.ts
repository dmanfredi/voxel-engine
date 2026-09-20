/**
 * Entity render pipeline — shader, GPU pipeline, and draw logic for
 * non-voxel entities (enemies, etc.).
 *
 * Reuses the main shader's group 0 bind group (VP matrix, textures, skybox).
 * Group 1 is per-entity: model matrix + texture layer.
 */

import {
	buildMaterialLUT,
	GAMMA_WGSL,
	RENDER_MODE_WGSL,
	SHARED_UNIFORMS_WGSL,
	SKY_SAMPLE_WGSL,
	SPECULAR_WGSL,
	SRGB_TO_LINEAR_WGSL,
	TONEMAP_WGSL,
} from './shader/shared';
import { SUN_DIRECTION_WGSL } from './lighting';
import { msaaVariants } from './render-config';

// mat4x4f(64) + u32 texLayer(4) + f32 texScale(4) + alignment padding(8)
// + vec4f effectTint(16) = 96. effectTint.rgb is the overlay color and alpha
// is its blend strength.
const ENTITY_UNIFORM_SIZE = 96;

const entityShader = /*wgsl*/ `
	${buildMaterialLUT()}
	${TONEMAP_WGSL}
	${SKY_SAMPLE_WGSL}
	${GAMMA_WGSL}
	${SRGB_TO_LINEAR_WGSL}
	${RENDER_MODE_WGSL}
	${SUN_DIRECTION_WGSL}
	${SPECULAR_WGSL}

	${SHARED_UNIFORMS_WGSL}

	struct EntityUniforms {
		model: mat4x4f,
		texLayer: u32,
		texScale: f32,
		effectTint: vec4f,
	}

	struct Vertex {
		@location(0) position: vec3f,
		@location(1) normal: vec3f,
		@location(2) uv: vec2f,
	}

	struct VSOutput {
		@builtin(position) position: vec4f,
		@location(0) uv: vec2f,
		@location(1) normal: vec3f,
		@location(2) worldPos: vec3f,
	}

	@group(0) @binding(0) var<uniform> uni: Uniforms;
	@group(0) @binding(1) var mySampler: sampler;
	@group(0) @binding(2) var myTexture: texture_2d_array<f32>;
	@group(0) @binding(3) var skySampler: sampler;
	@group(0) @binding(4) var skyTexture: texture_cube<f32>;

	@group(1) @binding(0) var<uniform> entity: EntityUniforms;

	@vertex fn vs(vert: Vertex) -> VSOutput {
		var out: VSOutput;
		let worldPos = (entity.model * vec4f(vert.position, 1.0)).xyz;
		out.position = uni.matrix * vec4f(worldPos, 1.0);
		// Uniform scale: normalize(mat3(model) * normal) is correct
		out.normal = normalize((entity.model * vec4f(vert.normal, 0.0)).xyz);
		out.uv = vert.uv * entity.texScale;
		out.worldPos = worldPos;
		return out;
	}

	@fragment fn fs(inp: VSOutput) -> @location(0) vec4f {
		let texColor = textureSample(myTexture, mySampler, inp.uv, entity.texLayer);
		if (uni.renderMode == RENDER_MODE_ALBEDO) {
			return vec4f(texColor.rgb, texColor.a);
		}
		if (uni.renderMode == RENDER_MODE_AO) {
			return vec4f(vec3f(1.0), 1.0);
		}

		// Smooth diffuse lighting (unlike voxel per-face step function)
		let n = normalize(inp.normal);
		let diffuse = max(dot(n, LIGHT_DIR), 0.0);
		let ambient = 0.5;
		// PINNED perceptual→linear pow — rationale on GAMMA in shader/shared.ts.
		let brightness = pow(ambient + (1.0 - ambient) * diffuse, GAMMA);
		if (uni.renderMode == RENDER_MODE_LIGHTING) {
			return vec4f(vec3f(brightness), 1.0);
		}

		// Split specular matching the voxel shader: white sun glint +
		// Fresnel-weighted sky mirror. Entities don't sample the shadow map,
		// so the glint goes ungated by shadow.
		let viewDir = normalize(uni.eyePosition - inp.worldPos);
		let glintExponent = max(MATERIAL_SHININESS[entity.texLayer] + uni.shininess, 1.0);
		let glintStrength = max(MATERIAL_SPEC_STRENGTH[entity.texLayer] + uni.specularStrength, 0.0);
		let reflectivity = clamp(MATERIAL_REFLECTIVITY[entity.texLayer] + uni.reflectivity, 0.0, 1.0);
		let roughness = clamp(MATERIAL_ROUGHNESS[entity.texLayer] + uni.roughness, 0.0, 1.0);
		let glint = sunGlint(n, viewDir, glintExponent) * glintStrength;
		let reflection = skyReflection(skyTexture, skySampler, n, viewDir, uni.skyIntensity, roughness) * reflectivity;
		let specular = vec3f(glint) + reflection;

		let final_color = texColor.rgb * brightness + specular;

		// Distance fog matching voxel shader
		let dist = length(inp.worldPos - uni.eyePosition);
		let fogFactor = clamp((uni.fogEnd - dist) / (uni.fogEnd - uni.fogStart), 0.0, 1.0);
		let fogColor = sampleSky(skyTexture, skySampler, -viewDir, uni.skyIntensity);
		let fogged = mix(fogColor, final_color, fogFactor);

		// Gameplay tint is authored in sRGB; blend it in linear scene light.
		let withEffect = mix(fogged, srgbToLinear(entity.effectTint.rgb), entity.effectTint.a);
		let mapped = applyTonemap(withEffect, uni.exposure, uni.tonemapMode);
		return vec4f(mapped, texColor.a);
	}
`;

export interface EntityRenderer {
	pipelines: Record<number, GPURenderPipeline>;
	xrayPipelines: Record<number, GPURenderPipeline>;
	sharedBindGroup0: GPUBindGroup;
	group1Layout: GPUBindGroupLayout;
}

export interface EntityRenderData {
	uniformBuffer: GPUBuffer;
	uniformF32: Float32Array<ArrayBuffer>;
	uniformU32: Uint32Array<ArrayBuffer>;
	bindGroup: GPUBindGroup;
	vertexBuffer: GPUBuffer;
	vertexCount: number;
}

export function initEntityRenderer(
	device: GPUDevice,
	targetFormat: GPUTextureFormat,
	mainGroup0BGL: GPUBindGroupLayout,
	sharedBindGroup0: GPUBindGroup,
): EntityRenderer {
	const module = device.createShaderModule({ code: entityShader });

	const group1Layout = device.createBindGroupLayout({
		label: 'entity group 1',
		entries: [
			{
				binding: 0,
				visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
				buffer: { type: 'uniform' },
			},
		],
	});

	const pipelineLayout = device.createPipelineLayout({
		bindGroupLayouts: [mainGroup0BGL, group1Layout],
	});

	function createEntityPipeline(
		sampleCount: number,
		xray: boolean,
	): GPURenderPipeline {
		return device.createRenderPipeline({
			label: `entity pipeline ${String(sampleCount)}x`,
			layout: pipelineLayout,
			vertex: {
				module,
				entryPoint: 'vs',
				buffers: [
					{
						arrayStride: 32, // pos(3) + normal(3) + uv(2) = 8 floats
						attributes: [
							{
								shaderLocation: 0,
								offset: 0,
								format: 'float32x3',
							},
							{
								shaderLocation: 1,
								offset: 12,
								format: 'float32x3',
							},
							{
								shaderLocation: 2,
								offset: 24,
								format: 'float32x2',
							},
						],
					},
				],
			},
			fragment: {
				module,
				entryPoint: 'fs',
				targets: [{ format: targetFormat }],
			},
			primitive: { cullMode: 'back' },
			depthStencil: {
				depthWriteEnabled: !xray,
				depthCompare: xray ? 'always' : 'less',
				format: 'depth24plus',
			},
			multisample: { count: sampleCount },
		});
	}

	return {
		pipelines: msaaVariants((count) => createEntityPipeline(count, false)),
		xrayPipelines: msaaVariants((count) =>
			createEntityPipeline(count, true),
		),
		sharedBindGroup0,
		group1Layout,
	};
}

export function createEntityRenderData(
	device: GPUDevice,
	renderer: EntityRenderer,
	vertices: Float32Array<ArrayBuffer>,
	vertexCount: number,
	texLayer: number,
	texScale: number,
): EntityRenderData {
	const vertexBuffer = device.createBuffer({
		label: 'entity vertex buffer',
		size: vertices.byteLength,
		usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
	});
	device.queue.writeBuffer(vertexBuffer, 0, vertices);

	const uniformF32 = new Float32Array(ENTITY_UNIFORM_SIZE / 4);
	const uniformU32 = new Uint32Array(uniformF32.buffer);
	uniformU32[16] = texLayer;
	uniformF32[17] = texScale;

	const uniformBuffer = device.createBuffer({
		label: 'entity uniform buffer',
		size: ENTITY_UNIFORM_SIZE,
		usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
	});

	const bindGroup = device.createBindGroup({
		label: 'entity bind group 1',
		layout: renderer.group1Layout,
		entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
	});

	return {
		uniformBuffer,
		uniformF32,
		uniformU32,
		bindGroup,
		vertexBuffer,
		vertexCount,
	};
}

export function updateEntityTransform(
	queue: GPUQueue,
	data: EntityRenderData,
	modelMatrix: Float32Array<ArrayBuffer>,
	effectR: number,
	effectG: number,
	effectB: number,
	effectStrength: number,
): void {
	data.uniformF32.set(modelMatrix, 0);
	// Indices 20..23 = offset 80: vec4f effectTint. texLayer/texScale at 16/17 are
	// written once at spawn and left alone — this write preserves them).
	data.uniformF32[20] = effectR;
	data.uniformF32[21] = effectG;
	data.uniformF32[22] = effectB;
	data.uniformF32[23] = effectStrength;
	queue.writeBuffer(data.uniformBuffer, 0, data.uniformF32);
}

export function drawEntities(
	pass: GPURenderPassEncoder,
	renderer: EntityRenderer,
	entities: EntityRenderData[],
	sampleCount: number,
	xray: boolean,
): void {
	if (entities.length === 0) return;
	pass.setPipeline(
		(xray ? renderer.xrayPipelines : renderer.pipelines)[sampleCount],
	);
	pass.setBindGroup(0, renderer.sharedBindGroup0);
	for (const e of entities) {
		pass.setBindGroup(1, e.bindGroup);
		pass.setVertexBuffer(0, e.vertexBuffer);
		pass.draw(e.vertexCount);
	}
}

export function destroyEntityRenderData(data: EntityRenderData): void {
	data.vertexBuffer.destroy();
	data.uniformBuffer.destroy();
}
